package main

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"math"
	"math/big"
	"os"
	"strings"
)

const cancelCheckChunkBytes = 1 << 20

// Рациональные границы execution segment (дроби 1/3, десятичные 0.5 и проценты 25% без ошибок округления double) и нарезка данных SPLIT.

type Fraction struct{ num, den *big.Int }

func (f Fraction) isZero() bool { return f.num != nil && f.num.Sign() == 0 }
func (f Fraction) isOne() bool  { return f.num != nil && f.den != nil && f.num.Cmp(f.den) == 0 }

func parseDecimalPart(raw string) (*big.Int, *big.Int, error) {
	t := strings.TrimSpace(raw)
	if t == "" {
		return nil, nil, fmt.Errorf("пустое число")
	}
	neg := false
	if strings.HasPrefix(t, "-") {
		neg = true
		t = t[1:]
	} else if strings.HasPrefix(t, "+") {
		t = t[1:]
	}
	if t == "" || t == "." {
		return nil, nil, fmt.Errorf("некорректное число %q", raw)
	}
	dot := strings.IndexByte(t, '.')
	digits := t
	fracLen := 0
	if dot >= 0 {
		if strings.IndexByte(t[dot+1:], '.') >= 0 {
			return nil, nil, fmt.Errorf("некорректное число %q", raw)
		}
		fracLen = len(t) - dot - 1
		digits = t[:dot] + t[dot+1:]
	}
	if digits == "" {
		return nil, nil, fmt.Errorf("некорректное число %q", raw)
	}
	for i := 0; i < len(digits); i++ {
		if digits[i] < '0' || digits[i] > '9' {
			return nil, nil, fmt.Errorf("некорректное число %q", raw)
		}
	}
	num, ok := new(big.Int).SetString(digits, 10)
	if !ok {
		return nil, nil, fmt.Errorf("некорректное число %q", raw)
	}
	if neg && num.Sign() != 0 {
		num.Neg(num)
	}
	den := big.NewInt(1)
	if fracLen > 0 {
		ten := big.NewInt(10)
		den.Exp(ten, big.NewInt(int64(fracLen)), nil)
	}
	return num, den, nil
}

func parseFraction(s string) (Fraction, error) {
	t := strings.TrimSpace(s)
	if t == "" {
		return Fraction{}, fmt.Errorf("некорректная дробь %q", s)
	}
	isPct := false
	if strings.HasSuffix(t, "%") {
		isPct = true
		t = strings.TrimSpace(t[:len(t)-1])
		if t == "" || strings.Contains(t, "%") || strings.Contains(t, "/") {
			return Fraction{}, fmt.Errorf("некорректная дробь %q", s)
		}
	} else if strings.Contains(t, "%") {
		return Fraction{}, fmt.Errorf("некорректная дробь %q", s)
	}

	var num, den *big.Int
	if i := strings.IndexByte(t, '/'); i >= 0 {
		if strings.IndexByte(t[i+1:], '/') >= 0 {
			return Fraction{}, fmt.Errorf("некорректная дробь %q", s)
		}
		nNum, nDen, err1 := parseDecimalPart(t[:i])
		dNum, dDen, err2 := parseDecimalPart(t[i+1:])
		if err1 != nil || err2 != nil || dNum.Sign() == 0 {
			return Fraction{}, fmt.Errorf("некорректная дробь %q", s)
		}
		num = new(big.Int).Mul(nNum, dDen)
		den = new(big.Int).Mul(nDen, dNum)
		if den.Sign() < 0 {
			num.Neg(num)
			den.Neg(den)
		}
	} else {
		var err error
		num, den, err = parseDecimalPart(t)
		if err != nil {
			return Fraction{}, fmt.Errorf("некорректная дробь %q", s)
		}
	}
	if isPct {
		den = new(big.Int).Mul(den, big.NewInt(100))
	}
	if den.Sign() == 0 {
		return Fraction{}, fmt.Errorf("некорректная дробь %q", s)
	}
	if num.Sign() == 0 {
		return Fraction{big.NewInt(0), big.NewInt(1)}, nil
	}
	absNum := new(big.Int).Abs(num)
	g := new(big.Int).GCD(nil, nil, absNum, den)
	if g.Sign() > 0 && g.Cmp(big.NewInt(1)) > 0 {
		num.Quo(num, g)
		den.Quo(den, g)
	}
	return Fraction{num, den}, nil
}

// floorTimes = floor(num*rows/den) (границы неотрицательные).
func (f Fraction) floorTimes(rows int64) int64 {
	x := new(big.Int).Mul(f.num, big.NewInt(rows))
	return new(big.Int).Div(x, f.den).Int64()
}

func segmentWidthFloat(start, end Fraction) float64 {
	rStart := new(big.Rat).SetFrac(start.num, start.den)
	rEnd := new(big.Rat).SetFrac(end.num, end.den)
	w, _ := new(big.Rat).Sub(rEnd, rStart).Float64()
	return w
}

func scaleVusBySegment(vus int, start, end Fraction) int {
	if vus <= 0 {
		return 0
	}
	w := segmentWidthFloat(start, end)
	if w <= 0 {
		return 0
	}
	if w >= 1 {
		return vus
	}
	return int(math.Round(float64(vus) * w))
}

func parseSegment(seg string) (Fraction, Fraction, error) {
	p := strings.Split(strings.TrimSpace(seg), ":")
	if len(p) != 2 {
		return Fraction{}, Fraction{}, fmt.Errorf("сегмент должен иметь вид a:b")
	}
	a, err := parseFraction(p[0])
	if err != nil {
		return Fraction{}, Fraction{}, err
	}
	b, err := parseFraction(p[1])
	if err != nil {
		return Fraction{}, Fraction{}, err
	}
	if a.num.Sign() < 0 {
		return Fraction{}, Fraction{}, fmt.Errorf("начало сегмента не может быть отрицательным: %q", seg)
	}
	if b.num.Cmp(b.den) > 0 {
		return Fraction{}, Fraction{}, fmt.Errorf("конец сегмента не может превышать 1: %q", seg)
	}
	if new(big.Int).Mul(a.num, b.den).Cmp(new(big.Int).Mul(b.num, a.den)) > 0 {
		return Fraction{}, Fraction{}, fmt.Errorf("начало сегмента больше конца: %q", seg)
	}
	return a, b, nil
}

// countRows считает число строк в файле через bufio.Reader.ReadSlice('\n') без аллокаций на строку и без OOM на длинных строках.
func countRows(ctx context.Context, path string, header bool) (int64, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return 0, err
	}
	f, err := os.Open(path)
	if err != nil {
		return 0, err
	}
	defer f.Close()
	r := bufio.NewReaderSize(f, 1<<16)
	var lines int64
	var bytesSinceCheck int64
	inLine := false
	for {
		frag, rerr := r.ReadSlice('\n')
		bytesSinceCheck += int64(len(frag))
		if bytesSinceCheck >= cancelCheckChunkBytes {
			bytesSinceCheck = 0
			if cerr := ctx.Err(); cerr != nil {
				return 0, cerr
			}
		}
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
	if err := ctx.Err(); err != nil {
		return 0, err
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
func splitData(ctx context.Context, path string, start, end Fraction, header bool) (total, from, to int64, err error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err = ctx.Err(); err != nil {
		return
	}
	total, err = countRows(ctx, path, header)
	if err != nil {
		return
	}
	from, to = start.floorTimes(total), end.floorTimes(total)
	if err = ctx.Err(); err != nil {
		return
	}
	if from == 0 && to == total {
		return total, from, to, nil
	}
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
	var bytesSinceCheck int64
	first := true
	inLine := false
	for {
		frag, rerr := r.ReadSlice('\n')
		bytesSinceCheck += int64(len(frag))
		if bytesSinceCheck >= cancelCheckChunkBytes {
			bytesSinceCheck = 0
			if cerr := ctx.Err(); cerr != nil {
				_ = out.Close()
				_ = os.Remove(tmp)
				return total, from, to, cerr
			}
		}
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
	if cerr := ctx.Err(); cerr != nil {
		_ = out.Close()
		_ = os.Remove(tmp)
		return total, from, to, cerr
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
