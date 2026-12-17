package main

import (
	"bufio"
	"fmt"
	"io"
	"math/big"
	"os"
	"strings"
)

// Рациональные границы execution segment (без ошибок округления double) и нарезка данных SPLIT.

type Fraction struct{ num, den *big.Int }

func parseFraction(s string) (Fraction, error) {
	t := strings.TrimSpace(s)
	num, den := t, "1"
	if i := strings.Index(t, "/"); i >= 0 {
		num, den = strings.TrimSpace(t[:i]), strings.TrimSpace(t[i+1:])
	}
	n, ok1 := new(big.Int).SetString(num, 10)
	d, ok2 := new(big.Int).SetString(den, 10)
	if !ok1 || !ok2 || d.Sign() == 0 {
		return Fraction{}, fmt.Errorf("некорректная дробь %q", s)
	}
	return Fraction{n, d}, nil
}

// floorTimes = floor(num*rows/den) (границы неотрицательные).
func (f Fraction) floorTimes(rows int64) int64 {
	x := new(big.Int).Mul(f.num, big.NewInt(rows))
	return new(big.Int).Div(x, f.den).Int64()
}

func parseSegment(seg string) (Fraction, Fraction, error) {
	p := strings.Split(seg, ":")
	if len(p) != 2 {
		return Fraction{}, Fraction{}, fmt.Errorf("сегмент должен иметь вид a:b")
	}
	a, err := parseFraction(p[0])
	if err != nil {
		return a, a, err
	}
	b, err := parseFraction(p[1])
	return a, b, err
}

// countRows считает число строк в файле через bufio.Reader.ReadSlice('\n') без аллокаций на строку и без OOM на длинных строках.
func countRows(path string, header bool) (int64, error) {
	f, err := os.Open(path)
	if err != nil {
		return 0, err
	}
	defer f.Close()
	r := bufio.NewReaderSize(f, 1<<16)
	var lines int64
	inLine := false
	for {
		frag, rerr := r.ReadSlice('\n')
		if rerr == bufio.ErrBufferFull {
			inLine = true
			continue
		}
		if len(frag) > 0 || inLine {
			lines++
			inLine = false
		}
		if rerr != nil {
			if rerr == io.EOF {
				break
			}
			return 0, rerr
		}
	}
	if header {
		if lines < 1 {
			return 0, nil
		}
		return lines - 1, nil
	}
	return lines, nil
}

// splitData перезаписывает файл: заголовок (если есть) + строки данных своего сегмента [floor(start*N), floor(end*N)).
// Использует ReadSlice('\n'): 0 аллокаций на строку и постоянное потребление памяти даже на многомегабайтной строке без '\n'.
func splitData(path string, start, end Fraction, header bool) (total, from, to int64, err error) {
	total, err = countRows(path, header)
	if err != nil {
		return
	}
	from, to = start.floorTimes(total), end.floorTimes(total)
	in, err := os.Open(path)
	if err != nil {
		return
	}
	defer in.Close()
	tmp := path + ".split.tmp"
	out, err := os.Create(tmp)
	if err != nil {
		return
	}
	w := bufio.NewWriterSize(out, 1<<16)
	r := bufio.NewReaderSize(in, 1<<16)
	var idx int64
	first := true
	inLine := false
	for {
		frag, rerr := r.ReadSlice('\n')
		if len(frag) > 0 {
			keep := (first && header) || (!(first && header) && idx >= from && idx < to)
			if keep {
				if _, werr := w.Write(frag); werr != nil {
					_ = out.Close()
					_ = os.Remove(tmp)
					return total, from, to, werr
				}
			}
		}
		if rerr == bufio.ErrBufferFull {
			inLine = true
			continue
		}
		if len(frag) > 0 || inLine {
			if first && header {
				first = false
			} else {
				first = false
				idx++
			}
			inLine = false
		}
		if rerr != nil {
			if rerr != io.EOF {
				_ = out.Close()
				_ = os.Remove(tmp)
				return total, from, to, rerr
			}
			break
		}
	}
	if err = w.Flush(); err != nil {
		_ = out.Close()
		_ = os.Remove(tmp)
		return
	}
	if err = out.Close(); err != nil {
		_ = os.Remove(tmp)
		return
	}
	_ = in.Close()
	err = os.Rename(tmp, path)
	return
}
