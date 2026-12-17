package main

import (
	"archive/tar"
	"compress/gzip"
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
