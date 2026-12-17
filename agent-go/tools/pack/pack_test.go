package main

import (
	"archive/tar"
	"archive/zip"
	"bytes"
	"compress/gzip"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestBuildLinuxTarsOmitBatNormalizeShAndStreamFiles(t *testing.T) {
	root := t.TempDir()
	appDir := filepath.Join(root, "k6-lab")
	if err := os.MkdirAll(filepath.Join(appDir, "dist", "agent", "linux-amd64"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(appDir, "install.sh"), []byte("#!/bin/sh\r\necho ok\r\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(appDir, "start.bat"), []byte("@echo off\r\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(appDir, "k6-lab-admin.jar"), []byte("fake-jar-payload"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(appDir, "dist", "agent", "linux-amd64", "k6-agent"), []byte("elf-agent"), 0o644); err != nil {
		t.Fatal(err)
	}

	// Создаём минимальный фейковый архив JRE для buildLinuxTar
	jreTgz := filepath.Join(root, "jre.tar.gz")
	{
		jf, err := os.Create(jreTgz)
		if err != nil {
			t.Fatal(err)
		}
		gz := gzip.NewWriter(jf)
		tw := tar.NewWriter(gz)
		body := []byte("java-bin")
		_ = tw.WriteHeader(&tar.Header{Name: "jdk-17-jre/bin/java", Mode: 0o755, Size: int64(len(body)), Typeflag: tar.TypeReg})
		_, _ = tw.Write(body)
		_ = tw.Close()
		_ = gz.Close()
		_ = jf.Close()
	}

	slimPath := filepath.Join(root, "slim.tar.gz")
	if err := buildLinuxSlimTar(root, "amd64", []item{{Kind: "AGENT", Arch: "LINUX_AMD64", File: "agent/linux-amd64/k6-agent", Default: true}}, slimPath); err != nil {
		t.Fatalf("buildLinuxSlimTar: %v", err)
	}

	fullPath := filepath.Join(root, "full.tar.gz")
	if err := buildLinuxTar(root, jreTgz, fullPath); err != nil {
		t.Fatalf("buildLinuxTar: %v", err)
	}

	for _, archivePath := range []string{slimPath, fullPath} {
		f, err := os.Open(archivePath)
		if err != nil {
			t.Fatal(err)
		}
		gz, err := gzip.NewReader(f)
		if err != nil {
			_ = f.Close()
			t.Fatal(err)
		}
		tr := tar.NewReader(gz)
		entries := map[string]string{}
		for {
			h, err := tr.Next()
			if err == io.EOF {
				break
			}
			if err != nil {
				t.Fatal(err)
			}
			if strings.HasSuffix(h.Name, ".bat") {
				t.Fatalf("в Linux-архив %s попал Windows-скрипт %s", archivePath, h.Name)
			}
			b, _ := io.ReadAll(tr)
			entries[h.Name] = string(b)
		}
		_ = gz.Close()
		_ = f.Close()

		if entries["k6-lab/install.sh"] != "#!/bin/sh\necho ok\n" {
			t.Fatalf("CRLF не нормализован в %s: %q", archivePath, entries["k6-lab/install.sh"])
		}
		if entries["k6-lab/k6-lab-admin.jar"] != "fake-jar-payload" {
			t.Fatalf("повреждён потоковый файл jar в %s: %q", archivePath, entries["k6-lab/k6-lab-admin.jar"])
		}
	}
}

func TestIsRealArtifactAndRunPackSkipsLfsStubs(t *testing.T) {
	dir := t.TempDir()
	lfsStub := []byte("version https://git-lfs.github.com/spec/v1\noid sha256:0123456789abcdef\nsize 45000000\n")

	// 1. Прямая проверка isRealArtifact
	if isRealArtifact(filepath.Join(dir, "missing"), minArtifactBytes) {
		t.Fatal("несуществующий файл должен отклоняться")
	}
	if isRealArtifact(dir, 0) {
		t.Fatal("каталог должен отклоняться")
	}
	stubFile := filepath.Join(dir, "stub.bin")
	if err := os.WriteFile(stubFile, lfsStub, 0o644); err != nil {
		t.Fatal(err)
	}
	if isRealArtifact(stubFile, 10) {
		t.Fatal("LFS-указатель должен отклоняться даже при малом minBytes")
	}
	// Даже большой файл с LFS-префиксом должен отклоняться
	paddedLfs := append(append([]byte(nil), lfsStub...), bytes.Repeat([]byte("A"), minArtifactBytes)...)
	bigLfsFile := filepath.Join(dir, "big-lfs.bin")
	if err := os.WriteFile(bigLfsFile, paddedLfs, 0o644); err != nil {
		t.Fatal(err)
	}
	if isRealArtifact(bigLfsFile, minArtifactBytes) {
		t.Fatal("файл с заголовком Git LFS должен отклоняться независимо от размера")
	}

	smallReal := filepath.Join(dir, "small.bin")
	if err := os.WriteFile(smallReal, []byte("\x7fELF-too-small"), 0o644); err != nil {
		t.Fatal(err)
	}
	if isRealArtifact(smallReal, minArtifactBytes) {
		t.Fatal("файл меньше minBytes должен отклоняться")
	}

	realBin := bytes.Repeat([]byte("\x7fELF"), minArtifactBytes/4+16)
	okFile := filepath.Join(dir, "real.bin")
	if err := os.WriteFile(okFile, realBin, 0o755); err != nil {
		t.Fatal(err)
	}
	if !isRealArtifact(okFile, minArtifactBytes) {
		t.Fatal("реальный бинарь >= 1 МиБ должен приниматься")
	}

	// 2. Сквозная проверка runPack:
	// - linux-amd64 k6 и JRE — реальные (> 1 МиБ)
	// - linux-amd64 xk6, linux-arm64 k6 и linux-arm64 JRE — 134-байтные заглушки Git LFS
	root := t.TempDir()
	distDir := filepath.Join(root, "k6-lab", "dist")
	for _, sub := range []string{
		filepath.Join(distDir, "agent", "linux-amd64"),
		filepath.Join(distDir, "k6", "linux-amd64"),
		filepath.Join(distDir, "xk6", "full", "linux-amd64"),
		filepath.Join(distDir, "k6", "linux-arm64"),
	} {
		if err := os.MkdirAll(sub, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(distDir, "agent", "linux-amd64", "k6-agent"), []byte("elf-agent"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(distDir, "k6", "linux-amd64", "k6"), realBin, 0o755); err != nil {
		t.Fatal(err)
	}
	// Заглушки LFS в dist/
	if err := os.WriteFile(filepath.Join(distDir, "xk6", "full", "linux-amd64", "k6"), lfsStub, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(distDir, "k6", "linux-arm64", "k6"), lfsStub, 0o755); err != nil {
		t.Fatal(err)
	}

	// Каталог JRE: amd64 — валидный tar.gz >= 1 МиБ (несжатый поток нулей со сжатием NoCompression), arm64 — 134-байтная LFS-заглушка
	jreDir := filepath.Join(root, "jre-src")
	if err := os.MkdirAll(jreDir, 0o755); err != nil {
		t.Fatal(err)
	}
	amd64Jre := filepath.Join(jreDir, "temurin-jre17-linux-amd64.tar.gz")
	{
		jf, err := os.Create(amd64Jre)
		if err != nil {
			t.Fatal(err)
		}
		gz, _ := gzip.NewWriterLevel(jf, gzip.NoCompression)
		tw := tar.NewWriter(gz)
		javaPayload := bytes.Repeat([]byte("J"), minArtifactBytes+4096)
		_ = tw.WriteHeader(&tar.Header{
			Name:       "jdk-17.0.12+7-jre/bin/java",
			Mode:       0o755,
			Size:       int64(len(javaPayload)),
			Typeflag:   tar.TypeReg,
			Uid:        1001,
			Gid:        121,
			Uname:      "jenkins",
			Gname:      "docker",
			Format:     tar.FormatPAX,
			PAXRecords: map[string]string{"VENDOR.test": "stale"},
		})
		_, _ = tw.Write(javaPayload)
		_ = tw.Close()
		_ = gz.Close()
		_ = jf.Close()
	}
	if err := os.WriteFile(filepath.Join(jreDir, "temurin-jre17-linux-arm64.tar.gz"), lfsStub, 0o644); err != nil {
		t.Fatal(err)
	}

	if err := runPack(root, "1.7.1", "0.1.0+test", jreDir); err != nil {
		t.Fatalf("runPack не должен падать на LFS-заглушке arm64 JRE: %v", err)
	}

	// manifest.json не должен содержать заглушки xk6-amd64 и k6-arm64, а k6-amd64 должен стать default=true
	mfBytes, err := os.ReadFile(filepath.Join(distDir, "manifest.json"))
	if err != nil {
		t.Fatal(err)
	}
	var mf struct {
		Items []item `json:"items"`
	}
	if err := json.Unmarshal(mfBytes, &mf); err != nil {
		t.Fatal(err)
	}
	if len(mf.Items) != 2 {
		t.Fatalf("ожидались только AGENT и K6 (amd64), получено: %+v", mf.Items)
	}
	for _, it := range mf.Items {
		if it.Kind == "XK6" || it.Arch == "LINUX_ARM64" {
			t.Fatalf("заглушка LFS попала в manifest.json: %+v", it)
		}
		if it.Kind == "K6" && !it.Default {
			t.Fatalf("при пропуске LFS-заглушки XK6 базовый K6 должен быть default=true: %+v", it)
		}
	}

	// Заглушка arm64 JRE пропущена (архив не создан), а amd64 создан и заголовки JRE очищены от UID/GID/PAX
	if _, err := os.Stat(filepath.Join(root, "k6-lab-linux-arm64.tar.gz")); !os.IsNotExist(err) {
		t.Fatalf("архив arm64 с LFS-заглушкой JRE не должен создаваться: err=%v", err)
	}
	zr, err := zip.OpenReader(filepath.Join(root, "k6-lab-portable.zip"))
	if err != nil {
		t.Fatal(err)
	}
	for _, zf := range zr.File {
		if strings.Contains(zf.Name, "xk6/full/linux-amd64/k6") || strings.Contains(zf.Name, "k6/linux-arm64/k6") {
			_ = zr.Close()
			t.Fatalf("заглушка LFS упакована в portable.zip: %s", zf.Name)
		}
	}
	_ = zr.Close()

	// Проверяем очистку UID/GID/Uname/Gname/PAXRecords в k6-lab-linux-amd64.tar.gz
	tf, err := os.Open(filepath.Join(root, "k6-lab-linux-amd64.tar.gz"))
	if err != nil {
		t.Fatal(err)
	}
	defer tf.Close()
	tgz, err := gzip.NewReader(tf)
	if err != nil {
		t.Fatal(err)
	}
	defer tgz.Close()
	tr := tar.NewReader(tgz)
	sawJava := false
	for {
		h, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(h.Name, "xk6/full/linux-amd64/k6") || strings.Contains(h.Name, "k6/linux-arm64/k6") {
			t.Fatalf("заглушка LFS попала в linux tar.gz: %s", h.Name)
		}
		if h.Name == "k6-lab/jre/bin/java" {
			sawJava = true
			if h.Uid != 0 || h.Gid != 0 || h.Uname != "" || h.Gname != "" || h.PAXRecords["VENDOR.test"] != "" {
				t.Fatalf("метаданные заголовка JRE не очищены: uid=%d gid=%d uname=%q gname=%q pax=%v",
					h.Uid, h.Gid, h.Uname, h.Gname, h.PAXRecords)
			}
		}
	}
	if !sawJava {
		t.Fatal("k6-lab/jre/bin/java не найден в полном Linux-архиве")
	}
}

func TestBuildLinuxTarRejectsJrePathTraversal(t *testing.T) {
	for _, badHeader := range []*tar.Header{
		{Name: "jdk-17/../../etc/passwd", Mode: 0o644, Size: 1, Typeflag: tar.TypeReg},
		{Name: "/etc/shadow", Mode: 0o644, Size: 1, Typeflag: tar.TypeReg},
		{Name: "jdk-17/bin/escape", Typeflag: tar.TypeSymlink, Linkname: "../../../etc/passwd"},
		{Name: "jdk-17/bin/hardescape", Typeflag: tar.TypeLink, Linkname: "jdk-17/../../etc/passwd"},
	} {
		root := t.TempDir()
		if err := os.MkdirAll(filepath.Join(root, "k6-lab"), 0o755); err != nil {
			t.Fatal(err)
		}
		jreTgz := filepath.Join(root, "evil-jre.tar.gz")
		jf, err := os.Create(jreTgz)
		if err != nil {
			t.Fatal(err)
		}
		gz := gzip.NewWriter(jf)
		tw := tar.NewWriter(gz)
		if err := tw.WriteHeader(badHeader); err != nil {
			t.Fatal(err)
		}
		if badHeader.Typeflag == tar.TypeReg {
			_, _ = tw.Write([]byte("x"))
		}
		_ = tw.Close()
		_ = gz.Close()
		_ = jf.Close()

		out := filepath.Join(root, "out.tar.gz")
		if err := buildLinuxTar(root, jreTgz, out); err == nil {
			t.Fatalf("ожидался отказ для небезопасной записи JRE %+v", badHeader)
		}
	}
}

func TestBuildPortableZipCleansUpOnError(t *testing.T) {
	// Каталог root/k6-lab отсутствует -> filepath.Walk вернёт ошибку; созданный zip-файл обязан закрыться и удалиться.
	root := t.TempDir()
	out := filepath.Join(root, "k6-lab-portable.zip")
	if err := buildPortableZip(root, out, nil); err == nil {
		t.Fatal("ожидалась ошибка при отсутствии каталога k6-lab")
	}
	if _, err := os.Stat(out); !os.IsNotExist(err) {
		t.Fatalf("частичный zip-файл должен быть закрыт и удалён при ошибке: err=%v", err)
	}
}
