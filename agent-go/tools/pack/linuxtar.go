package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"strings"
	"time"
)

func sanitizeJreRelPath(entryName string) (string, bool, error) {
	s := strings.ReplaceAll(entryName, "\\", "/")
	for strings.HasPrefix(s, "./") {
		s = s[2:]
	}
	if strings.HasPrefix(s, "/") {
		return "", false, fmt.Errorf("абсолютный путь в архиве JRE: %s", entryName)
	}
	for _, seg := range strings.Split(s, "/") {
		if seg == ".." {
			return "", false, fmt.Errorf("недопустимый путь в архиве JRE: %s", entryName)
		}
	}
	i := strings.IndexByte(s, '/')
	if i < 0 {
		return "", true, nil
	}
	tail := strings.Trim(s[i+1:], "/")
	if tail == "" || tail == "." {
		return "", true, nil
	}
	relPath := path.Clean(tail)
	if relPath == "." || relPath == ".." || strings.HasPrefix(relPath, "../") || strings.HasPrefix(relPath, "/") {
		return "", false, fmt.Errorf("недопустимый путь в архиве JRE: %s", entryName)
	}
	return relPath, false, nil
}

func writeTarFile(tw *tar.Writer, p, name string, info os.FileInfo, mode int64) error {
	if strings.HasSuffix(name, ".sh") {
		data, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		data = bytes.ReplaceAll(data, []byte("\r\n"), []byte("\n"))
		if err := tw.WriteHeader(&tar.Header{
			Name:     name,
			Mode:     mode,
			Size:     int64(len(data)),
			ModTime:  info.ModTime(),
			Typeflag: tar.TypeReg,
		}); err != nil {
			return err
		}
		_, err = tw.Write(data)
		return err
	}
	in, err := os.Open(p)
	if err != nil {
		return err
	}
	if err := tw.WriteHeader(&tar.Header{
		Name:     name,
		Mode:     mode,
		Size:     info.Size(),
		ModTime:  info.ModTime(),
		Typeflag: tar.TypeReg,
	}); err != nil {
		_ = in.Close()
		return err
	}
	_, copyErr := io.Copy(tw, in)
	closeErr := in.Close()
	if copyErr != nil {
		return copyErr
	}
	return closeErr
}

// buildLinuxSlimTar собирает облегчённый готовый tar.gz для Linux БЕЗ встроенной JRE и БЕЗ чужих архитектур:
// подходит для серверов, где Java 17+ уже установлена; при этом k6-lab-admin.jar, Go-агент и k6 уже полностью собраны.
func buildLinuxSlimTar(root, arch string, archItems []item, out string) error {
	return buildLinuxSlimTarFiltered(root, arch, archItems, out, nil)
}

func buildLinuxSlimTarFiltered(root, arch string, archItems []item, out string, skipRel map[string]bool) (retErr error) {
	f, err := os.Create(out)
	if err != nil {
		return err
	}
	defer func() {
		if retErr != nil {
			_ = f.Close()
			_ = os.Remove(out)
		}
	}()
	gz, err := gzip.NewWriterLevel(f, gzip.DefaultCompression)
	if err != nil {
		return err
	}
	tw := tar.NewWriter(gz)
	base := filepath.Join(root, "k6-lab")
	otherArch := "/linux-arm64/"
	if arch == "arm64" {
		otherArch = "/linux-amd64/"
	}
	err = filepath.Walk(base, func(p string, info os.FileInfo, err error) error {
		if err != nil || info.IsDir() {
			return err
		}
		rel, _ := filepath.Rel(root, p)
		name := filepath.ToSlash(rel)
		if skipRel[name] {
			return nil
		}
		// Пропускаем Windows-скрипты (.bat), чужую архитектуру, JRE и общий manifest.json (ниже запишем отфильтрованный)
		if strings.HasSuffix(name, ".bat") ||
			strings.Contains(name, otherArch) ||
			strings.Contains(name, "/dist/jre/") ||
			name == "k6-lab/dist/manifest.json" {
			return nil
		}
		mode := int64(0o644)
		if strings.HasSuffix(name, ".sh") || strings.Contains(name, "/dist/agent/") || strings.HasSuffix(name, "/k6") {
			mode = 0o755
		}
		return writeTarFile(tw, p, name, info, mode)
	})
	if err != nil {
		return err
	}
	mf, err := json.MarshalIndent(map[string]any{"items": archItems}, "", "  ")
	if err != nil {
		return err
	}
	if err := tw.WriteHeader(&tar.Header{
		Name:     "k6-lab/dist/manifest.json",
		Mode:     0o644,
		Size:     int64(len(mf)),
		ModTime:  time.Now(),
		Typeflag: tar.TypeReg,
	}); err != nil {
		return err
	}
	if _, err := tw.Write(mf); err != nil {
		return err
	}
	if err := tw.Close(); err != nil {
		return err
	}
	if err := gz.Close(); err != nil {
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	st, _ := os.Stat(out)
	fmt.Printf("Готово: %s (%d МБ, облегчённая сборка без JRE, только linux-%s)\n", out, st.Size()/1e6, arch)
	return nil
}

// buildLinuxTar собирает tar.gz для Linux с встроенной JRE: админка запускается без установленной Java (start.sh берёт jre/bin/java).
func buildLinuxTar(root, jreTgz, out string) error {
	return buildLinuxTarFiltered(root, jreTgz, out, nil)
}

func buildLinuxTarFiltered(root, jreTgz, out string, skipRel map[string]bool) (retErr error) {
	f, err := os.Create(out)
	if err != nil {
		return err
	}
	defer func() {
		if retErr != nil {
			_ = f.Close()
			_ = os.Remove(out)
		}
	}()
	gz, err := gzip.NewWriterLevel(f, gzip.BestSpeed)
	if err != nil {
		return err
	}
	tw := tar.NewWriter(gz)
	base := filepath.Join(root, "k6-lab")
	err = filepath.Walk(base, func(p string, info os.FileInfo, err error) error {
		if err != nil || info.IsDir() {
			return err
		}
		rel, _ := filepath.Rel(root, p)
		name := filepath.ToSlash(rel)
		if skipRel[name] || strings.HasSuffix(name, ".bat") {
			return nil
		}
		mode := int64(0o644)
		if strings.HasSuffix(name, ".sh") || strings.Contains(name, "/dist/agent/") || strings.HasSuffix(name, "/k6") {
			mode = 0o755
		}
		return writeTarFile(tw, p, name, info, mode)
	})
	if err != nil {
		return err
	}
	// JRE: переносим записи архива Temurin, заменяя верхний каталог jdk-17.x-jre на k6-lab/jre
	jf, err := os.Open(jreTgz)
	if err != nil {
		return err
	}
	defer jf.Close()
	jg, err := gzip.NewReader(jf)
	if err != nil {
		return err
	}
	defer jg.Close()
	tr := tar.NewReader(jg)
	for {
		h, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return err
		}
		if h.Typeflag == tar.TypeXGlobalHeader || h.Typeflag == tar.TypeXHeader {
			continue
		}
		relPath, skip, serr := sanitizeJreRelPath(h.Name)
		if serr != nil {
			return serr
		}
		if skip {
			continue
		}
		if h.Typeflag == tar.TypeDir {
			h.Name = "k6-lab/jre/" + relPath + "/"
		} else {
			h.Name = "k6-lab/jre/" + relPath
		}
		switch h.Typeflag {
		case tar.TypeLink:
			linkRel, skipLink, lerr := sanitizeJreRelPath(h.Linkname)
			if lerr != nil || skipLink {
				return fmt.Errorf("недопустимая жёсткая ссылка в архиве JRE: %s", h.Linkname)
			}
			h.Linkname = "k6-lab/jre/" + linkRel
		case tar.TypeSymlink:
			rawLink := strings.ReplaceAll(h.Linkname, "\\", "/")
			if strings.HasPrefix(rawLink, "/") {
				return fmt.Errorf("абсолютная символьная ссылка в архиве JRE: %s", h.Linkname)
			}
			resolved := path.Clean(path.Join(path.Dir(relPath), rawLink))
			if resolved == ".." || strings.HasPrefix(resolved, "../") || strings.HasPrefix(resolved, "/") {
				return fmt.Errorf("символьная ссылка выходит за пределы JRE: %s -> %s", h.Name, h.Linkname)
			}
		}
		h.Uid = 0
		h.Gid = 0
		h.Uname = ""
		h.Gname = ""
		h.Format = tar.FormatUnknown
		h.PAXRecords = nil
		h.Xattrs = nil
		if err := tw.WriteHeader(h); err != nil {
			return err
		}
		if h.Typeflag == tar.TypeReg {
			if _, err := io.Copy(tw, tr); err != nil {
				return err
			}
		}
	}
	if err := tw.Close(); err != nil {
		return err
	}
	if err := gz.Close(); err != nil {
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	st, _ := os.Stat(out)
	fmt.Printf("Готово: %s (%d МБ, с JRE 17)\n", out, st.Size()/1e6)
	return nil
}
