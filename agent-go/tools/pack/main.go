// pack - формирует dist/manifest.json и zip-архив портативной сборки (замена python-скрипта: Go и так нужен для сборки агента).
//
//	go run ./tools/pack <каталог portable> <версия k6> <версия агента>
package main

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
)

type item struct {
	Kind    string `json:"kind"`
	Label   string `json:"label"`
	Version string `json:"version"`
	Arch    string `json:"arch"`
	File    string `json:"file"`
	Default bool   `json:"default"`
}

func exists(p string) bool {
	st, err := os.Stat(p)
	return err == nil && !st.IsDir()
}

func main() {
	if len(os.Args) < 3 {
		fmt.Fprintln(os.Stderr, "usage: pack <portable-dir> <k6-version> [agent-version]")
		os.Exit(2)
	}
	root, k6v := os.Args[1], os.Args[2]
	agentV := "portable"
	if len(os.Args) > 3 {
		agentV = os.Args[3]
	}
	dist := filepath.Join(root, "k6-lab", "dist")
	arch := [][2]string{{"linux-amd64", "LINUX_AMD64"}, {"linux-arm64", "LINUX_ARM64"}}
	var items []item
	for _, a := range arch {
		d, e := a[0], a[1]
		hasXk6 := exists(filepath.Join(dist, "xk6", "full", d, "k6"))
		if exists(filepath.Join(dist, "agent", d, "k6-agent")) {
			items = append(items, item{"AGENT", "", agentV, e, "agent/" + d + "/k6-agent", true})
		}
		if hasXk6 {
			items = append(items, item{"XK6", "full", k6v + "-ext", e, "xk6/full/" + d + "/k6", true})
		}
		if exists(filepath.Join(dist, "k6", d, "k6")) {
			items = append(items, item{"K6", "", k6v, e, "k6/" + d + "/k6", !hasXk6})
		}
		if exists(filepath.Join(dist, "jre", d, "temurin-jre21.tar.gz")) {
			items = append(items, item{"JRE", "", "21", e, "jre/" + d + "/temurin-jre21.tar.gz", true})
		}
	}
	mf, _ := json.MarshalIndent(map[string]any{"items": items}, "", "  ")
	if err := os.WriteFile(filepath.Join(dist, "manifest.json"), mf, 0o644); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	if err := extractEmbeddedFonts(filepath.Join(root, "k6-lab")); err != nil {
		fmt.Fprintln(os.Stderr, "fonts:", err)
		os.Exit(1)
	}
	out := filepath.Join(root, "k6-lab-portable.zip")
	f, err := os.Create(out)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	zw := zip.NewWriter(f)
	err = filepath.Walk(filepath.Join(root, "k6-lab"), func(p string, info os.FileInfo, err error) error {
		if err != nil || info.IsDir() {
			return err
		}
		rel, _ := filepath.Rel(root, p)
		h, err := zip.FileInfoHeader(info)
		if err != nil {
			return err
		}
		h.Name = filepath.ToSlash(rel)
		h.Method = zip.Deflate
		mode := os.FileMode(0o644)
		// исполняемые файлы: скрипты запуска (.sh) и бинари для Linux внутри dist/
		if strings.HasSuffix(h.Name, ".sh") || strings.Contains(h.Name, "/dist/agent/") || strings.HasSuffix(h.Name, "/k6") {
			mode = 0o755
		}
		h.SetMode(mode)
		w, err := zw.CreateHeader(h)
		if err != nil {
			return err
		}
		if strings.HasSuffix(h.Name, ".sh") {
			data, err := os.ReadFile(p)
			if err != nil {
				return err
			}
			data = []byte(strings.ReplaceAll(string(data), "\r\n", "\n"))
			_, err = w.Write(data)
			return err
		}
		in, err := os.Open(p)
		if err != nil {
			return err
		}
		defer in.Close()
		_, err = io.Copy(w, in)
		return err
	})
	if err == nil {
		err = zw.Close()
	}
	if err == nil {
		err = f.Close()
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	st, _ := os.Stat(out)
	fmt.Printf("Готово: %s (%d МБ, дистрибутивов: %d)\n", out, st.Size()/1e6, len(items))
	// Облегчённые готовые сборки для Linux БЕЗ встроенной JRE (когда Java 17+ уже установлена на сервере)
	// и только под нужную архитектуру (без балласта чужой архитектуры и .bat-скриптов):
	for _, pair := range [][2]string{{"amd64", "LINUX_AMD64"}, {"arm64", "LINUX_ARM64"}} {
		a, archEnum := pair[0], pair[1]
		var archItems []item
		for _, it := range items {
			if it.Arch == archEnum && it.Kind != "JRE" {
				archItems = append(archItems, it)
			}
		}
		if len(archItems) == 0 {
			continue
		}
		slimOut := filepath.Join(root, "k6-lab-linux-"+a+"-slim.tar.gz")
		if err := buildLinuxSlimTar(root, a, archItems, slimOut); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
	}
	// Полные Linux-сборки со встроенной JRE: четвёртый аргумент - каталог с temurin-jre17-linux-<arch>.tar.gz
	if len(os.Args) > 4 {
		for _, a := range []string{"amd64", "arm64"} {
			jre := filepath.Join(os.Args[4], "temurin-jre17-linux-"+a+".tar.gz")
			if !exists(jre) {
				continue
			}
			if err := buildLinuxTar(root, jre, filepath.Join(root, "k6-lab-linux-"+a+".tar.gz")); err != nil {
				fmt.Fprintln(os.Stderr, err)
				os.Exit(1)
			}
		}
	}
}

// extractEmbeddedFonts извлекает шрифты DejaVu (*.ttf) из BOOT-INF/lib/dejavu-fonts-*.jar внутри k6-lab-admin.jar
// в каталог k6-lab/fonts/, чтобы start.sh / ctl.sh могли передать их fontconfig и sun.java2d.fontpath на headless Linux без шрифтов ОС.
func extractEmbeddedFonts(appDir string) error {
	jarPath := filepath.Join(appDir, "k6-lab-admin.jar")
	if !exists(jarPath) {
		return nil
	}
	zr, err := zip.OpenReader(jarPath)
	if err != nil {
		return err
	}
	defer zr.Close()
	fontsDir := filepath.Join(appDir, "fonts")
	if err := os.MkdirAll(fontsDir, 0o755); err != nil {
		return err
	}
	extracted := 0
	for _, f := range zr.File {
		if !strings.HasPrefix(f.Name, "BOOT-INF/lib/dejavu-fonts-") || !strings.HasSuffix(f.Name, ".jar") {
			continue
		}
		rc, err := f.Open()
		if err != nil {
			return err
		}
		innerBytes, err := io.ReadAll(rc)
		_ = rc.Close()
		if err != nil {
			return err
		}
		innerZr, err := zip.NewReader(bytes.NewReader(innerBytes), int64(len(innerBytes)))
		if err != nil {
			return err
		}
		for _, zf := range innerZr.File {
			if !strings.HasPrefix(zf.Name, "fonts/") || !strings.HasSuffix(strings.ToLower(zf.Name), ".ttf") {
				continue
			}
			irc, err := zf.Open()
			if err != nil {
				return err
			}
			ttfBytes, err := io.ReadAll(irc)
			_ = irc.Close()
			if err != nil {
				return err
			}
			if err := os.WriteFile(filepath.Join(fontsDir, filepath.Base(zf.Name)), ttfBytes, 0o644); err != nil {
				return err
			}
			extracted++
		}
	}
	if extracted == 0 {
		return fmt.Errorf("не найдены шрифты DejaVu в %s", jarPath)
	}
	return nil
}
