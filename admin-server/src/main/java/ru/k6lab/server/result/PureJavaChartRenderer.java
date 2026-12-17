package ru.k6lab.server.result;

import org.apache.fontbox.ttf.CmapLookup;
import org.apache.fontbox.ttf.GlyphData;
import org.apache.fontbox.ttf.TTFParser;
import org.apache.fontbox.ttf.TrueTypeFont;

import javax.imageio.ImageIO;
import java.awt.geom.AffineTransform;
import java.awt.geom.GeneralPath;
import java.awt.geom.PathIterator;
import java.awt.image.BufferedImage;
import java.awt.image.DataBufferInt;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.time.Instant;
import java.time.ZoneId;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Автономный рендерер карточек графиков в стиле Grafana (PNG) БЕЗ вызовов {@code java.awt.Font},
 * {@code FontMetrics}, {@code GraphicsEnvironment} и {@code BufferedImage.createGraphics()}.
 * <p>
 * На минимальных headless Linux-серверах (SLES/RHEL/контейнеры без установленных системных шрифтов
 * и/или {@code /etc/fonts/fonts.conf}) обращение к {@code sun.font.FontManagerFactory} выбрасывает
 * {@code InternalError: java.lang.reflect.InvocationTargetException}. Этот рендерер читает встроенные
 * {@code /fonts/DejaVuSans.ttf} и {@code /fonts/DejaVuSans-Bold.ttf} напрямую через Apache FontBox
 * и растеризует контуры глифов и линии графика прямо в массив пикселей {@code int[]}.
 */
final class PureJavaChartRenderer {

    private static final int OUTER_PAD = 4, HEADER_H = 36, TABLE_HEAD_H = 25, TABLE_ROW_H = 23, TABLE_FOOT_H = 21;
    private static final int TABLE_PAD = 12, MAX_AUTO_WIDTH = 3200;
    private static final int SIDE_LEGEND_MAX = 540, SIDE_LEGEND_AUTO_MAX = 1600;
    private static final byte[] EMPTY_COV = new byte[0];

    private record GlyphBmp(int w, int h, int xOff, int yOff, float advance, byte[] cov) {
    }

    private static final class TtfFace {
        final TrueTypeFont ttf;
        final CmapLookup cmap;
        final int unitsPerEm;
        final float ascRatio;
        final float descRatio;

        TtfFace(TrueTypeFont ttf) throws IOException {
            this.ttf = ttf;
            this.cmap = ttf.getUnicodeCmapLookup(false);
            int upm = ttf.getUnitsPerEm();
            this.unitsPerEm = upm > 0 ? upm : 2048;
            var hh = ttf.getHorizontalHeader();
            this.ascRatio = hh != null && hh.getAscender() > 0 ? (hh.getAscender() / (float) this.unitsPerEm) : 0.92f;
            this.descRatio = hh != null && hh.getDescender() < 0 ? (-hh.getDescender() / (float) this.unitsPerEm) : 0.24f;
        }
    }

    private static final Object FONT_LOCK = new Object();
    private static volatile TtfFace regularFace;
    private static volatile TtfFace boldFace;
    private static final ConcurrentHashMap<Long, GlyphBmp> GLYPH_CACHE = new ConcurrentHashMap<>(512);

    private PureJavaChartRenderer() {
    }

    private static TtfFace face(boolean bold) {
        if (regularFace == null) {
            synchronized (FONT_LOCK) {
                if (regularFace == null) {
                    boldFace = loadFace("/fonts/DejaVuSans-Bold.ttf");
                    regularFace = loadFace("/fonts/DejaVuSans.ttf");
                    if (boldFace == null) {
                        boldFace = regularFace;
                    }
                }
            }
        }
        return bold && boldFace != null ? boldFace : regularFace;
    }

    private static TtfFace loadFace(String path) {
        try (InputStream in = PureJavaChartRenderer.class.getResourceAsStream(path)) {
            if (in == null) {
                return null;
            }
            return new TtfFace(new TTFParser(false, true).parse(in));
        } catch (IOException e) {
            try (InputStream in2 = PureJavaChartRenderer.class.getResourceAsStream(path)) {
                if (in2 == null) {
                    return null;
                }
                return new TtfFace(new TTFParser().parse(in2));
            } catch (IOException ex) {
                return null;
            }
        }
    }

    private static int ascent(boolean bold, float sizePx) {
        TtfFace f = face(bold);
        float r = f != null ? f.ascRatio : 0.92f;
        return Math.max(1, Math.round(sizePx * r));
    }

    private static int descent(boolean bold, float sizePx) {
        TtfFace f = face(bold);
        float r = f != null ? f.descRatio : 0.24f;
        return Math.max(1, Math.round(sizePx * r));
    }

    private static GlyphBmp glyph(boolean bold, float sizePx, int cp) {
        int tenth = Math.max(40, Math.round(sizePx * 10f));
        long key = (bold ? (1L << 62) : 0L) | ((long) tenth << 32) | (cp & 0xFFFFFFFFL);
        GlyphBmp cached = GLYPH_CACHE.get(key);
        if (cached != null) {
            return cached;
        }
        GlyphBmp built = rasterizeGlyph(bold, tenth / 10f, cp);
        if (GLYPH_CACHE.size() > 8192) {
            GLYPH_CACHE.clear();
        }
        GLYPH_CACHE.put(key, built);
        return built;
    }

    private static GlyphBmp rasterizeGlyph(boolean bold, float sizePx, int cp) {
        TtfFace f = face(bold);
        if (f == null || f.cmap == null) {
            return new GlyphBmp(0, 0, 0, 0, sizePx * 0.55f, EMPTY_COV);
        }
        GeneralPath gp;
        float advancePx;
        synchronized (FONT_LOCK) {
            try {
                int gid = f.cmap.getGlyphId(cp);
                if (gid <= 0 && cp != ' ') {
                    gid = f.cmap.getGlyphId('?');
                }
                double scale = sizePx / (double) f.unitsPerEm;
                advancePx = (float) (f.ttf.getAdvanceWidth(gid) * scale);
                if (cp == ' ' || Character.isWhitespace(cp)) {
                    return new GlyphBmp(0, 0, 0, 0, Math.max(sizePx * 0.28f, advancePx), EMPTY_COV);
                }
                GlyphData gd = f.ttf.getGlyph().getGlyph(gid);
                if (gd == null) {
                    return new GlyphBmp(0, 0, 0, 0, Math.max(sizePx * 0.28f, advancePx), EMPTY_COV);
                }
                gp = gd.getPath();
                if (gp == null) {
                    return new GlyphBmp(0, 0, 0, 0, Math.max(sizePx * 0.28f, advancePx), EMPTY_COV);
                }
                gp = (GeneralPath) gp.clone();
                gp.transform(AffineTransform.getScaleInstance(scale, -scale));
            } catch (IOException e) {
                return new GlyphBmp(0, 0, 0, 0, sizePx * 0.55f, EMPTY_COV);
            }
        }

        // Разворачиваем кривые контура глифа в отрезки для 4x4 суперсэмплинга по правилу non-zero winding
        double[] segs = new double[256];
        int segLen = 0;
        double minX = Double.POSITIVE_INFINITY, minY = Double.POSITIVE_INFINITY;
        double maxX = Double.NEGATIVE_INFINITY, maxY = Double.NEGATIVE_INFINITY;
        double sx = 0, sy = 0, cx = 0, cy = 0;
        double[] coords = new double[6];
        PathIterator pi = gp.getPathIterator(null, 0.18);
        while (!pi.isDone()) {
            int type = pi.currentSegment(coords);
            switch (type) {
                case PathIterator.SEG_MOVETO -> {
                    sx = cx = coords[0];
                    sy = cy = coords[1];
                }
                case PathIterator.SEG_LINETO -> {
                    double nx = coords[0], ny = coords[1];
                    if (Math.abs(ny - cy) > 1e-7) {
                        if (segLen + 4 > segs.length) {
                            segs = Arrays.copyOf(segs, segs.length * 2);
                        }
                        segs[segLen++] = cx;
                        segs[segLen++] = cy;
                        segs[segLen++] = nx;
                        segs[segLen++] = ny;
                        minX = Math.min(minX, Math.min(cx, nx));
                        maxX = Math.max(maxX, Math.max(cx, nx));
                        minY = Math.min(minY, Math.min(cy, ny));
                        maxY = Math.max(maxY, Math.max(cy, ny));
                    }
                    cx = nx;
                    cy = ny;
                }
                case PathIterator.SEG_CLOSE -> {
                    if (Math.abs(sy - cy) > 1e-7) {
                        if (segLen + 4 > segs.length) {
                            segs = Arrays.copyOf(segs, segs.length * 2);
                        }
                        segs[segLen++] = cx;
                        segs[segLen++] = cy;
                        segs[segLen++] = sx;
                        segs[segLen++] = sy;
                        minX = Math.min(minX, Math.min(cx, sx));
                        maxX = Math.max(maxX, Math.max(cx, sx));
                        minY = Math.min(minY, Math.min(cy, sy));
                        maxY = Math.max(maxY, Math.max(cy, sy));
                    }
                    cx = sx;
                    cy = sy;
                }
                default -> {
                }
            }
            pi.next();
        }
        if (segLen == 0 || maxX <= minX || maxY <= minY) {
            return new GlyphBmp(0, 0, 0, 0, advancePx, EMPTY_COV);
        }
        int x0 = (int) Math.floor(minX);
        int y0 = (int) Math.floor(minY);
        int w = Math.min(256, Math.max(1, (int) Math.ceil(maxX) - x0));
        int h = Math.min(256, Math.max(1, (int) Math.ceil(maxY) - y0));
        byte[] cov = new byte[w * h];
        int[] rowHits = new int[w];
        double[] ixBuf = new double[64];
        int[] dirBuf = new int[64];

        for (int py = 0; py < h; py++) {
            Arrays.fill(rowHits, 0);
            for (int sySub = 0; sySub < 4; sySub++) {
                double scanY = y0 + py + (sySub + 0.5) * 0.25;
                int nIx = 0;
                for (int s = 0; s < segLen; s += 4) {
                    double ax = segs[s], ay = segs[s + 1], bx = segs[s + 2], by = segs[s + 3];
                    if ((ay <= scanY && by > scanY) || (by <= scanY && ay > scanY)) {
                        double t = (scanY - ay) / (by - ay);
                        double ix = ax + t * (bx - ax);
                        int dir = by > ay ? 1 : -1;
                        if (nIx >= ixBuf.length) {
                            ixBuf = Arrays.copyOf(ixBuf, ixBuf.length * 2);
                            dirBuf = Arrays.copyOf(dirBuf, dirBuf.length * 2);
                        }
                        int ins = nIx++;
                        while (ins > 0 && ixBuf[ins - 1] > ix) {
                            ixBuf[ins] = ixBuf[ins - 1];
                            dirBuf[ins] = dirBuf[ins - 1];
                            ins--;
                        }
                        ixBuf[ins] = ix;
                        dirBuf[ins] = dir;
                    }
                }
                int winding = 0;
                double spanStart = 0;
                for (int k = 0; k < nIx; k++) {
                    int prevW = winding;
                    winding += dirBuf[k];
                    if (prevW == 0 && winding != 0) {
                        spanStart = ixBuf[k];
                    } else if (prevW != 0 && winding == 0) {
                        double spanEnd = ixBuf[k];
                        int sub0 = Math.max(0, (int) Math.ceil((spanStart - x0) * 4.0 - 0.5));
                        int sub1 = Math.min(w * 4, (int) Math.ceil((spanEnd - x0) * 4.0 - 0.5));
                        for (int sub = sub0; sub < sub1; sub++) {
                            rowHits[sub >> 2]++;
                        }
                    }
                }
            }
            int rowOff = py * w;
            for (int px = 0; px < w; px++) {
                cov[rowOff + px] = (byte) rowHits[px];
            }
        }
        return new GlyphBmp(w, h, x0, y0, advancePx, cov);
    }

    static int textWidth(String s, boolean bold, float sizePx) {
        if (s == null || s.isEmpty()) {
            return 0;
        }
        float sum = 0f;
        for (int i = 0; i < s.length(); ) {
            int cp = s.codePointAt(i);
            i += Character.charCount(cp);
            sum += glyph(bold, sizePx, cp).advance();
        }
        return Math.round(sum);
    }

    private static String fitText(String s, boolean bold, float sizePx, int maxW) {
        if (s == null || s.isEmpty()) {
            return "";
        }
        if (textWidth(s, bold, sizePx) <= maxW) {
            return s;
        }
        float ellipsisAdv = glyph(bold, sizePx, '…').advance();
        float budget = maxW - ellipsisAdv;
        float sum = 0f;
        int lastEnd = 0;
        for (int i = 0; i < s.length(); ) {
            int cp = s.codePointAt(i);
            int next = i + Character.charCount(cp);
            float adv = glyph(bold, sizePx, cp).advance();
            if (lastEnd > 0 && Math.round(sum + adv) > budget) {
                break;
            }
            sum += adv;
            lastEnd = next;
            if (Math.round(sum) > budget) {
                break;
            }
            i = next;
        }
        if (lastEnd <= 0) {
            lastEnd = s.offsetByCodePoints(0, 1);
        }
        if (lastEnd >= s.length()) {
            return s;
        }
        return s.substring(0, lastEnd) + "…";
    }

    private static final class Canvas {
        final int w;
        final int h;
        final int[] px;
        int clipX0, clipY0, clipX1, clipY1;

        Canvas(int w, int h) {
            this.w = w;
            this.h = h;
            this.px = new int[w * h];
            resetClip();
        }

        void resetClip() {
            this.clipX0 = 0;
            this.clipY0 = 0;
            this.clipX1 = w;
            this.clipY1 = h;
        }

        void setClip(int x, int y, int cw, int ch) {
            this.clipX0 = Math.max(0, x);
            this.clipY0 = Math.max(0, y);
            this.clipX1 = Math.min(w, x + cw);
            this.clipY1 = Math.min(h, y + ch);
        }

        void blendPixel(int x, int y, int rgb, int alpha) {
            if (x < clipX0 || x >= clipX1 || y < clipY0 || y >= clipY1 || alpha <= 0) {
                return;
            }
            int idx = y * w + x;
            if (alpha >= 255) {
                px[idx] = rgb & 0xFFFFFF;
                return;
            }
            int dst = px[idx];
            int inv = 255 - alpha;
            int r = (((rgb >> 16) & 0xFF) * alpha + ((dst >> 16) & 0xFF) * inv + 127) / 255;
            int g = (((rgb >> 8) & 0xFF) * alpha + ((dst >> 8) & 0xFF) * inv + 127) / 255;
            int b = ((rgb & 0xFF) * alpha + (dst & 0xFF) * inv + 127) / 255;
            px[idx] = (r << 16) | (g << 8) | b;
        }

        void fillRect(int x, int y, int rw, int rh, int rgb, int alpha) {
            int x0 = Math.max(clipX0, x);
            int y0 = Math.max(clipY0, y);
            int x1 = Math.min(clipX1, x + rw);
            int y1 = Math.min(clipY1, y + rh);
            if (x1 <= x0 || y1 <= y0) {
                return;
            }
            int c = rgb & 0xFFFFFF;
            if (alpha >= 255) {
                for (int yy = y0; yy < y1; yy++) {
                    Arrays.fill(px, yy * w + x0, yy * w + x1, c);
                }
            } else {
                for (int yy = y0; yy < y1; yy++) {
                    for (int xx = x0; xx < x1; xx++) {
                        blendPixel(xx, yy, c, alpha);
                    }
                }
            }
        }

        void drawHLine(int x0, int x1, int y, int rgb) {
            if (x1 < x0) {
                int t = x0;
                x0 = x1;
                x1 = t;
            }
            fillRect(x0, y, x1 - x0 + 1, 1, rgb, 255);
        }

        void drawVLine(int x, int y0, int y1, int rgb) {
            if (y1 < y0) {
                int t = y0;
                y0 = y1;
                y1 = t;
            }
            fillRect(x, y0, 1, y1 - y0 + 1, rgb, 255);
        }

        void fillRoundRect(int x, int y, int rw, int rh, int radius, int rgb) {
            if (rw <= 0 || rh <= 0) {
                return;
            }
            double r = Math.max(0, Math.min(radius, Math.min(rw, rh) / 2.0));
            if (r < 0.5) {
                fillRect(x, y, rw, rh, rgb, 255);
                return;
            }
            int x0 = Math.max(clipX0, x);
            int y0 = Math.max(clipY0, y);
            int x1 = Math.min(clipX1, x + rw);
            int y1 = Math.min(clipY1, y + rh);
            double cxL = x + r, cxR = x + rw - r;
            double cyT = y + r, cyB = y + rh - r;
            for (int yy = y0; yy < y1; yy++) {
                double py = yy + 0.5;
                boolean inCornerY = py < cyT || py > cyB;
                if (!inCornerY) {
                    Arrays.fill(px, yy * w + x0, yy * w + x1, rgb & 0xFFFFFF);
                    continue;
                }
                double dy = py < cyT ? (cyT - py) : (py - cyB);
                for (int xx = x0; xx < x1; xx++) {
                    double pxc = xx + 0.5;
                    if (pxc >= cxL && pxc <= cxR) {
                        px[yy * w + xx] = rgb & 0xFFFFFF;
                    } else {
                        double dx = pxc < cxL ? (cxL - pxc) : (pxc - cxR);
                        double dist = Math.hypot(dx, dy);
                        double cov = r + 0.5 - dist;
                        if (cov > 0) {
                            blendPixel(xx, yy, rgb, Math.min(255, (int) Math.round(cov * 255)));
                        }
                    }
                }
            }
        }

        void drawRoundRect(int x, int y, int rw, int rh, int radius, int rgb) {
            if (rw <= 0 || rh <= 0) {
                return;
            }
            double r = Math.max(0, Math.min(radius, Math.min(rw, rh) / 2.0));
            int ir = (int) Math.ceil(r);
            drawHLine(x + ir, x + rw - ir, y, rgb);
            drawHLine(x + ir, x + rw - ir, y + rh, rgb);
            drawVLine(x, y + ir, y + rh - ir, rgb);
            drawVLine(x + rw, y + ir, y + rh - ir, rgb);
            if (ir <= 0) {
                return;
            }
            double[][] centers = {
                    {x + r, y + r, -1, -1},
                    {x + rw - r, y + r, 1, -1},
                    {x + r, y + rh - r, -1, 1},
                    {x + rw - r, y + rh - r, 1, 1}
            };
            for (double[] c : centers) {
                double cx = c[0], cy = c[1], sx = c[2], sy = c[3];
                int bx0 = (int) Math.floor(sx < 0 ? x - 1 : cx);
                int bx1 = (int) Math.ceil(sx < 0 ? cx : x + rw + 1);
                int by0 = (int) Math.floor(sy < 0 ? y - 1 : cy);
                int by1 = (int) Math.ceil(sy < 0 ? cy : y + rh + 1);
                for (int yy = by0; yy <= by1; yy++) {
                    for (int xx = bx0; xx <= bx1; xx++) {
                        double dx = (xx + 0.5) - cx;
                        double dy = (yy + 0.5) - cy;
                        if (dx * sx < -0.5 || dy * sy < -0.5) {
                            continue;
                        }
                        double d = Math.abs(Math.hypot(dx, dy) - r);
                        if (d < 1.0) {
                            blendPixel(xx, yy, rgb, (int) Math.round((1.0 - d) * 255));
                        }
                    }
                }
            }
        }

        void fillCircle(double cx, double cy, double radius, int rgb) {
            int x0 = (int) Math.floor(cx - radius - 1);
            int x1 = (int) Math.ceil(cx + radius + 1);
            int y0 = (int) Math.floor(cy - radius - 1);
            int y1 = (int) Math.ceil(cy + radius + 1);
            for (int yy = y0; yy <= y1; yy++) {
                for (int xx = x0; xx <= x1; xx++) {
                    double d = Math.hypot((xx + 0.5) - cx, (yy + 0.5) - cy);
                    double cov = radius + 0.5 - d;
                    if (cov > 0) {
                        blendPixel(xx, yy, rgb, Math.min(255, (int) Math.round(cov * 255)));
                    }
                }
            }
        }

        void drawSegment(double x0, double y0, double x1, double y1, double widthPx, int rgb) {
            double half = widthPx * 0.5;
            double pad = half + 1.0;
            int minX = Math.max(clipX0, (int) Math.floor(Math.min(x0, x1) - pad));
            int maxX = Math.min(clipX1 - 1, (int) Math.ceil(Math.max(x0, x1) + pad));
            int minY = Math.max(clipY0, (int) Math.floor(Math.min(y0, y1) - pad));
            int maxY = Math.min(clipY1 - 1, (int) Math.ceil(Math.max(y0, y1) + pad));
            if (maxX < minX || maxY < minY) {
                return;
            }
            double vx = x1 - x0, vy = y1 - y0;
            double len2 = vx * vx + vy * vy;
            for (int yy = minY; yy <= maxY; yy++) {
                double py = yy + 0.5;
                for (int xx = minX; xx <= maxX; xx++) {
                    double px0 = xx + 0.5;
                    double t = len2 < 1e-9 ? 0.0 : ((px0 - x0) * vx + (py - y0) * vy) / len2;
                    if (t < 0.0) {
                        t = 0.0;
                    } else if (t > 1.0) {
                        t = 1.0;
                    }
                    double projX = x0 + t * vx;
                    double projY = y0 + t * vy;
                    double dist = Math.hypot(px0 - projX, py - projY);
                    double cov = half + 0.5 - dist;
                    if (cov > 0) {
                        blendPixel(xx, yy, rgb, Math.min(255, (int) Math.round(cov * 255)));
                    }
                }
            }
        }

        void drawPolyline(double[] xs, double[] ys, double widthPx, int rgb, boolean dashed) {
            int n = Math.min(xs.length, ys.length);
            if (n < 2) {
                return;
            }
            if (!dashed) {
                for (int i = 1; i < n; i++) {
                    drawSegment(xs[i - 1], ys[i - 1], xs[i], ys[i], widthPx, rgb);
                }
                return;
            }
            double dashOn = 5.0, dashOff = 4.0, cycle = dashOn + dashOff;
            double phase = 0.0;
            for (int i = 1; i < n; i++) {
                double ax = xs[i - 1], ay = ys[i - 1], bx = xs[i], by = ys[i];
                double segLen = Math.hypot(bx - ax, by - ay);
                if (segLen < 1e-6) {
                    continue;
                }
                double ux = (bx - ax) / segLen, uy = (by - ay) / segLen;
                double pos = 0.0;
                while (pos < segLen) {
                    double inCycle = phase % cycle;
                    if (inCycle < dashOn) {
                        double step = Math.min(dashOn - inCycle, segLen - pos);
                        drawSegment(ax + ux * pos, ay + uy * pos, ax + ux * (pos + step), ay + uy * (pos + step), widthPx, rgb);
                        pos += step;
                        phase += step;
                    } else {
                        double step = Math.min(cycle - inCycle, segLen - pos);
                        pos += step;
                        phase += step;
                    }
                }
            }
        }

        void fillAreaUnderPolyline(double[] xs, double[] ys, double baseY, int rgb, int alpha) {
            int n = Math.min(xs.length, ys.length);
            if (n < 2) {
                return;
            }
            for (int i = 1; i < n; i++) {
                double ax = xs[i - 1], ay = ys[i - 1], bx = xs[i], by = ys[i];
                if (bx < ax) {
                    double tx = ax; ax = bx; bx = tx;
                    double ty = ay; ay = by; by = ty;
                }
                int xStart = Math.max(clipX0, (int) Math.ceil(ax - 0.5));
                int xEnd = Math.min(clipX1 - 1, (int) Math.floor(bx - 0.5));
                double span = bx - ax;
                for (int xx = xStart; xx <= xEnd; xx++) {
                    double t = span < 1e-6 ? 0.5 : ((xx + 0.5) - ax) / span;
                    t = Math.max(0.0, Math.min(1.0, t));
                    double curveY = ay + t * (by - ay);
                    int yTop = (int) Math.round(Math.min(curveY, baseY));
                    int yBot = (int) Math.round(Math.max(curveY, baseY));
                    if (yBot > yTop) {
                        fillRect(xx, yTop, 1, yBot - yTop, rgb, alpha);
                    }
                }
            }
        }

        void drawText(String s, int x, int baseY, boolean bold, float sizePx, int rgb) {
            if (s == null || s.isEmpty()) {
                return;
            }
            float penX = x;
            for (int i = 0; i < s.length(); ) {
                int cp = s.codePointAt(i);
                i += Character.charCount(cp);
                GlyphBmp g = glyph(bold, sizePx, cp);
                if (g.w() > 0 && g.h() > 0) {
                    int gx0 = Math.round(penX) + g.xOff();
                    int gy0 = baseY + g.yOff();
                    byte[] cov = g.cov();
                    for (int gy = 0; gy < g.h(); gy++) {
                        int row = gy * g.w();
                        int dy = gy0 + gy;
                        if (dy < clipY0 || dy >= clipY1) {
                            continue;
                        }
                        for (int gx = 0; gx < g.w(); gx++) {
                            int c = cov[row + gx] & 0xFF;
                            if (c > 0) {
                                blendPixel(gx0 + gx, dy, rgb, c >= 16 ? 255 : (c * 255 + 8) / 16);
                            }
                        }
                    }
                }
                penX += g.advance();
            }
        }

        void drawRight(String s, int rightX, int baseY, boolean bold, float sizePx, int rgb) {
            drawText(s, rightX - textWidth(s, bold, sizePx), baseY, bold, sizePx, rgb);
        }
    }

    static byte[] render(ChartRenderer.PanelSpec spec) throws IOException {
        ChartStyle cs = spec.style();
        boolean dark = cs.theme() == ChartStyle.Theme.DARK;
        int bg = dark ? 0x181B1F : 0xFFFFFF;
        int plotBg = dark ? 0x14171B : 0xFCFDFF;
        int grid = dark ? 0x252B33 : 0xE8ECF2;
        int text = dark ? 0xD8DCE6 : 0x1F2937;
        int mutedText = dark ? 0x8E96A4 : 0x64748B;
        int accent = dark ? 0x6EA8FE : 0x1D5EC4;
        int cardBorder = dark ? 0x2D333D : 0xD8DFE9;

        List<ChartRenderer.LegendRow> allRows = spec.legendRows();
        int totalSeries = allRows.size();
        List<ChartRenderer.LegendRow> rows = cs.legend() == ChartStyle.Legend.NONE
                ? List.of()
                : ChartRenderer.sortAndCapLegendRows(allRows, cs);

        boolean showLegend = cs.legend() != ChartStyle.Legend.NONE && !rows.isEmpty();
        boolean hasStats = showLegend && cs.stats() && rows.stream().anyMatch(ChartRenderer.LegendRow::hasStats);
        boolean truncated = showLegend && rows.size() < totalSeries;
        String hLast = colHeader("Last", ChartStyle.SortBy.LAST, cs);
        String hMean = colHeader("Mean", ChartStyle.SortBy.MEAN, cs);
        String hMax = colHeader("Max", ChartStyle.SortBy.MAX, cs);

        float szTitle = 13.5f, szBadge = 10f, szHead = 10.5f, szRow = 11f, szFoot = 10f;
        int swatchW = 16, swatchGap = 9, cellPadX = 10, colGap = 18;
        int wLabelNat = textWidth("Серия", true, szHead);
        int wLast = hasStats ? Math.max(46, textWidth(hLast, true, szHead)) : 0;
        int wMean = hasStats ? Math.max(46, textWidth(hMean, true, szHead)) : 0;
        int wMax = hasStats ? Math.max(46, textWidth(hMax, true, szHead)) : 0;
        for (ChartRenderer.LegendRow r : rows) {
            wLabelNat = Math.max(wLabelNat, textWidth(r.label(), false, szRow));
            if (hasStats && r.hasStats()) {
                wLast = Math.max(wLast, textWidth(r.last(), false, szRow));
                wMean = Math.max(wMean, textWidth(r.mean(), false, szRow));
                wMax = Math.max(wMax, textWidth(r.max(), false, szRow));
            }
        }

        int statsBlockW = hasStats ? (colGap + wLast + colGap + wMean + colGap + wMax) : 0;
        int naturalTableW = cellPadX + swatchW + swatchGap + wLabelNat + statsBlockW + cellPadX + 10;
        int tableH = showLegend ? ((hasStats ? TABLE_HEAD_H : 0) + rows.size() * TABLE_ROW_H + (truncated ? TABLE_FOOT_H : 0) + 2) : 0;

        int plotW = cs.width();
        int plotH = cs.height();
        int outW, outH, plotX, plotY, tblX = 0, tblY = 0, tblW = 0;
        int cardX = OUTER_PAD, cardY = OUTER_PAD;

        if (!showLegend) {
            outW = cs.width();
            outH = cs.height();
            plotW = Math.max(120, outW - 2 * OUTER_PAD - 2);
            plotH = Math.max(120, outH - 2 * OUTER_PAD - HEADER_H - 2);
            plotX = cardX + 1;
            plotY = cardY + HEADER_H + 1;
        } else if (cs.legend() == ChartStyle.Legend.BOTTOM) {
            int desiredOutW = cs.width();
            if (cs.autoWidth()) {
                int needW = naturalTableW + 2 * (TABLE_PAD + OUTER_PAD);
                if (needW > desiredOutW) {
                    desiredOutW = Math.min(MAX_AUTO_WIDTH, needW);
                }
            }
            outW = desiredOutW;
            plotW = outW - 2 * OUTER_PAD - 2;
            plotH = cs.height();
            outH = 2 * OUTER_PAD + HEADER_H + plotH + tableH + TABLE_PAD + 2;
            plotX = cardX + 1;
            plotY = cardY + HEADER_H + 1;
            tblX = cardX + TABLE_PAD;
            tblY = plotY + plotH + 2;
            tblW = outW - 2 * (OUTER_PAD + TABLE_PAD);
        } else {
            int sideCap = cs.autoWidth()
                    ? Math.min(SIDE_LEGEND_AUTO_MAX, Math.max(SIDE_LEGEND_MAX, MAX_AUTO_WIDTH - cs.width() - 2 * OUTER_PAD))
                    : SIDE_LEGEND_MAX;
            tblW = Math.min(sideCap, Math.max(220, naturalTableW));
            int panelW = tblW + 2 * TABLE_PAD;
            outW = Math.min(MAX_AUTO_WIDTH, cs.width() + panelW + 2 * OUTER_PAD);
            int innerW = outW - 2 * OUTER_PAD - 2;
            plotW = Math.min(cs.width(), innerW - 180);
            panelW = innerW - plotW;
            tblW = Math.max(160, panelW - 2 * TABLE_PAD);
            int bodyH = Math.max(plotH, tableH + 2 * TABLE_PAD);
            outH = 2 * OUTER_PAD + HEADER_H + bodyH + 2;
            boolean left = cs.legend() == ChartStyle.Legend.LEFT;
            plotX = left ? (cardX + 1 + panelW) : (cardX + 1);
            plotY = cardY + HEADER_H + 1;
            tblX = left ? (cardX + TABLE_PAD) : (plotX + plotW + TABLE_PAD);
            tblY = cardY + HEADER_H + TABLE_PAD;
        }

        Canvas cv = new Canvas(outW, outH);
        cv.fillRect(0, 0, outW, outH, bg, 255);

        drawPlot(cv, spec, plotX, plotY, plotW, plotH, dark, bg, plotBg, grid, mutedText);

        int cardW = outW - 2 * OUTER_PAD;
        int cardH = outH - 2 * OUTER_PAD;
        String unitBadge = spec.yTitle() == null ? "" : spec.yTitle().strip();
        drawPanelHeader(cv, spec.title() == null ? "" : spec.title(), unitBadge, rows.size(), totalSeries, cs,
                cardX, cardY, cardW, HEADER_H, szTitle, szBadge, dark, accent, cardBorder);

        if (showLegend) {
            drawLegendTable(cv, rows, totalSeries, cs, hasStats, hLast, hMean, hMax, tblX, tblY, tblW, tableH,
                    szHead, szRow, szFoot, swatchW, swatchGap, cellPadX, colGap, wLast, wMean, wMax,
                    dark, plotBg, text, mutedText, accent);
        }

        cv.drawRoundRect(cardX, cardY, cardW - 1, cardH - 1, 8, cardBorder);

        BufferedImage bi = new BufferedImage(outW, outH, BufferedImage.TYPE_INT_RGB);
        int[] dst = ((DataBufferInt) bi.getRaster().getDataBuffer()).getData();
        System.arraycopy(cv.px, 0, dst, 0, cv.px.length);
        ByteArrayOutputStream bos = new ByteArrayOutputStream(Math.max(4096, outW * outH / 8));
        ImageIO.write(bi, "png", bos);
        return bos.toByteArray();
    }

    private static void drawPlot(Canvas cv, ChartRenderer.PanelSpec spec, int plotX, int plotY, int plotW, int plotH,
                                 boolean dark, int bg, int plotBg, int grid, int mutedText) {
        cv.fillRect(plotX, plotY, plotW, plotH, bg, 255);

        double minX = Double.POSITIVE_INFINITY, maxX = Double.NEGATIVE_INFINITY;
        double minY = 0.0, maxY = 0.0;
        int dataSeriesCount = 0;
        for (ChartRenderer.SeriesSpec s : spec.series()) {
            if (!s.dashed()) {
                dataSeriesCount++;
            }
            for (double xv : s.x()) {
                if (Double.isFinite(xv)) {
                    minX = Math.min(minX, xv);
                    maxX = Math.max(maxX, xv);
                }
            }
            for (double yv : s.y()) {
                if (Double.isFinite(yv)) {
                    minY = Math.min(minY, yv);
                    maxY = Math.max(maxY, yv);
                }
            }
        }
        if (!Double.isFinite(minX) || !Double.isFinite(maxX)) {
            minX = 0.0;
            maxX = 1.0;
        } else if (Math.abs(maxX - minX) < 1e-6) {
            double pad = spec.timeBase() != null ? 30_000.0 : 0.5;
            minX -= pad;
            maxX += pad;
        }
        double yLow = minY < 0 ? minY * 1.08 : 0.0;
        double yHigh = maxY > 0 ? maxY * 1.08 : (minY >= 0 ? 1.0 : 0.0);
        if (Math.abs(yHigh - yLow) < 1e-9) {
            yHigh = yLow + 1.0;
        }

        float tickFont = 10f;
        float axisTitleFont = 10.5f;
        int targetYTicks = Math.max(3, Math.min(7, plotH / 48));
        double[] yTicks = niceTicks(yLow, yHigh, targetYTicks);
        String[] yLabels = new String[yTicks.length];
        int maxYLblW = 24;
        double yStep = yTicks.length >= 2 ? Math.abs(yTicks[1] - yTicks[0]) : Math.abs(yHigh - yLow);
        for (int i = 0; i < yTicks.length; i++) {
            yLabels[i] = formatAxisNum(yTicks[i], yStep);
            maxYLblW = Math.max(maxYLblW, textWidth(yLabels[i], false, tickFont));
        }

        boolean hasXTitle = spec.xTitle() != null && !spec.xTitle().isBlank();
        int padLeft = maxYLblW + 18;
        int padRight = 16;
        int padTop = 12;
        int padBottom = hasXTitle ? 42 : 26;

        int gx = plotX + padLeft;
        int gy = plotY + padTop;
        int gw = Math.max(60, plotW - padLeft - padRight);
        int gh = Math.max(60, plotH - padTop - padBottom);

        cv.fillRect(gx, gy, gw, gh, plotBg, 255);

        // Горизонтальная сетка и подписи оси Y
        int ascTick = ascent(false, tickFont);
        int descTick = descent(false, tickFont);
        for (int i = 0; i < yTicks.length; i++) {
            double tv = yTicks[i];
            if (tv < yLow - 1e-9 || tv > yHigh + 1e-9) {
                continue;
            }
            int py = gy + (int) Math.round((yHigh - tv) / (yHigh - yLow) * (gh - 1));
            cv.drawHLine(gx, gx + gw - 1, py, grid);
            cv.drawRight(yLabels[i], gx - 7, py + (ascTick - descTick) / 2, false, tickFont, mutedText);
        }

        // Вертикальная сетка и подписи оси X
        int targetXTicks = Math.max(3, Math.min(10, gw / 145));
        double[] xTicks = spec.timeBase() != null
                ? niceTimeTicks(minX, maxX, targetXTicks)
                : niceTicks(minX, maxX, targetXTicks);
        DateTimeFormatter timeFmt = spec.timeBase() != null
                ? DateTimeFormatter.ofPattern(ChartRenderer.datePattern(spec.timeBase())).withZone(ZoneId.systemDefault())
                : null;
        double xStep = xTicks.length >= 2 ? Math.abs(xTicks[1] - xTicks[0]) : Math.abs(maxX - minX);
        int lastLabelRight = Integer.MIN_VALUE;
        for (double tv : xTicks) {
            if (tv < minX - 1e-6 || tv > maxX + 1e-6) {
                continue;
            }
            int px = gx + (int) Math.round((tv - minX) / (maxX - minX) * (gw - 1));
            cv.drawVLine(px, gy, gy + gh - 1, grid);
            cv.drawVLine(px, gy + gh, gy + gh + 3, grid);
            String lbl = timeFmt != null
                    ? timeFmt.format(Instant.ofEpochMilli(Math.round(tv)))
                    : formatAxisNum(tv, xStep);
            int lw = textWidth(lbl, false, tickFont);
            int lx = Math.max(plotX + 4, Math.min(plotX + plotW - lw - 4, px - lw / 2));
            if (lx >= lastLabelRight + 8) {
                cv.drawText(lbl, lx, gy + gh + 5 + ascTick, false, tickFont, mutedText);
                lastLabelRight = lx + lw;
            }
        }

        if (hasXTitle) {
            int tw = textWidth(spec.xTitle(), false, axisTitleFont);
            cv.drawText(spec.xTitle(), gx + (gw - tw) / 2, plotY + plotH - 6, false, axisTitleFont, mutedText);
        }

        // Линии серий, мягкая заливка и маркеры внутри области плота
        cv.setClip(gx + 1, gy + 1, Math.max(1, gw - 2), Math.max(1, gh - 2));
        boolean fillArea = dataSeriesCount >= 1 && dataSeriesCount <= 2 && minY >= 0;
        int areaAlpha = dark ? 30 : 24;
        double zeroPy = gy + (yHigh - 0.0) / (yHigh - yLow) * (gh - 1);

        if (fillArea) {
            for (ChartRenderer.SeriesSpec s : spec.series()) {
                if (!s.dashed() && s.x().length >= 2) {
                    double[] pxs = mapCoords(s.x(), minX, maxX, gx, gw, false);
                    double[] pys = mapCoords(s.y(), yLow, yHigh, gy, gh, true);
                    cv.fillAreaUnderPolyline(pxs, pys, zeroPy, s.rgb(), areaAlpha);
                }
            }
        }
        for (ChartRenderer.SeriesSpec s : spec.series()) {
            double[] pxs = mapCoords(s.x(), minX, maxX, gx, gw, false);
            double[] pys = mapCoords(s.y(), yLow, yHigh, gy, gh, true);
            if (pxs.length >= 2) {
                cv.drawPolyline(pxs, pys, s.dashed() ? 1.5 : 2.2, s.rgb(), s.dashed());
            }
            if (s.markers() || pxs.length == 1) {
                for (int i = 0; i < pxs.length; i++) {
                    cv.fillCircle(pxs[i], pys[i], 3.5, s.rgb());
                }
            }
        }
        cv.resetClip();

        // Рамка области построения
        cv.drawHLine(gx, gx + gw - 1, gy, grid);
        cv.drawHLine(gx, gx + gw - 1, gy + gh - 1, grid);
        cv.drawVLine(gx, gy, gy + gh - 1, grid);
        cv.drawVLine(gx + gw - 1, gy, gy + gh - 1, grid);
    }

    private static double[] mapCoords(double[] vals, double lo, double hi, int origin, int spanPx, boolean invert) {
        double[] out = new double[vals.length];
        double range = hi - lo;
        double mult = (spanPx - 1) / range;
        for (int i = 0; i < vals.length; i++) {
            out[i] = invert
                    ? origin + (hi - vals[i]) * mult
                    : origin + (vals[i] - lo) * mult;
        }
        return out;
    }

    private static double[] niceTicks(double lo, double hi, int targetCount) {
        double span = Math.abs(hi - lo);
        if (span <= 0 || !Double.isFinite(span)) {
            return new double[]{lo};
        }
        double rawStep = span / Math.max(2, targetCount);
        double mag = Math.pow(10, Math.floor(Math.log10(rawStep)));
        double norm = rawStep / mag;
        double niceNorm = norm <= 1.2 ? 1.0 : norm <= 2.2 ? 2.0 : norm <= 3.0 ? 2.5 : norm <= 6.0 ? 5.0 : 10.0;
        double step = niceNorm * mag;
        double first = Math.ceil((lo - 1e-9) / step) * step;
        List<Double> list = new ArrayList<>(12);
        for (double v = first; v <= hi + step * 1e-6 && list.size() < 20; v += step) {
            list.add(Math.abs(v) < step * 1e-9 ? 0.0 : v);
        }
        return list.stream().mapToDouble(Double::doubleValue).toArray();
    }

    private static double[] niceTimeTicks(double loMs, double hiMs, int targetCount) {
        double span = Math.max(1000.0, hiMs - loMs);
        double raw = span / Math.max(2, targetCount);
        long[] steps = {
                1_000L, 2_000L, 5_000L, 10_000L, 15_000L, 30_000L,
                60_000L, 120_000L, 300_000L, 600_000L, 900_000L, 1_800_000L,
                3_600_000L, 7_200_000L, 14_400_000L, 21_600_000L, 43_200_000L, 86_400_000L
        };
        long step = steps[steps.length - 1];
        for (long candidate : steps) {
            if (candidate >= raw * 0.75) {
                step = candidate;
                break;
            }
        }
        long first = ((long) Math.ceil(loMs / (double) step)) * step;
        List<Double> out = new ArrayList<>(12);
        for (long t = first; t <= (long) Math.floor(hiMs) && out.size() < 20; t += step) {
            out.add((double) t);
        }
        if (out.isEmpty()) {
            out.add((loMs + hiMs) * 0.5);
        }
        return out.stream().mapToDouble(Double::doubleValue).toArray();
    }

    private static String formatAxisNum(double v, double step) {
        if (!Double.isFinite(v)) {
            return "";
        }
        if (Math.abs(v) < 1e-9) {
            return "0";
        }
        double a = Math.abs(v);
        if (a >= 1000 && step >= 1) {
            var sym = new java.text.DecimalFormatSymbols(Locale.ROOT);
            sym.setGroupingSeparator(' ');
            return new java.text.DecimalFormat("#,##0", sym).format(Math.round(v));
        }
        if (step >= 1 && Math.abs(v - Math.rint(v)) < 1e-6) {
            return Long.toString(Math.round(v));
        }
        int decimals = step >= 0.5 ? 1 : step >= 0.05 ? 2 : 3;
        String s = String.format(Locale.ROOT, "%." + decimals + "f", v);
        while (s.contains(".") && (s.endsWith("0") || s.endsWith("."))) {
            boolean dot = s.endsWith(".");
            s = s.substring(0, s.length() - 1);
            if (dot) {
                break;
            }
        }
        return s;
    }

    private static String colHeader(String name, ChartStyle.SortBy col, ChartStyle cs) {
        if (cs.sortBy() == col) {
            return name + (cs.sortDir() == ChartStyle.SortDir.ASC ? " ↑" : " ↓");
        }
        return name;
    }

    private static void drawPanelHeader(Canvas cv, String title, String unitBadge, int shown, int total, ChartStyle cs,
                                        int x, int y, int w, int h, float szTitle, float szBadge,
                                        boolean dark, int accent, int borderCol) {
        int headBg = dark ? 0x1E232A : 0xF5F7FB;
        int badgeBg = dark ? 0x282F3A : 0xE8EEF7;
        int badgeTxt = dark ? 0xB8C2D4 : 0x3B4960;

        cv.fillRoundRect(x + 1, y + 1, w - 2, h + 4, 4, headBg);
        cv.fillRect(x + 1, y + h - 4, w - 2, 5, headBg, 255);

        List<String> badges = new ArrayList<>();
        if (unitBadge != null && !unitBadge.isBlank()) {
            badges.add(unitBadge);
        }
        if (cs.legend() != ChartStyle.Legend.NONE && total > 0) {
            if (shown < total) {
                badges.add("Топ " + shown + " из " + total);
            } else if (total > 1) {
                badges.add(pluralSeries(total));
            }
        }
        if (cs.sortBy() != ChartStyle.SortBy.NONE) {
            String sortLbl = switch (cs.sortBy()) {
                case MAX -> "Max";
                case MEAN -> "Mean";
                case LAST -> "Last";
                case NONE -> "";
            };
            badges.add(sortLbl + (cs.sortDir() == ChartStyle.SortDir.ASC ? " ↑" : " ↓"));
        }

        int rightCursor = x + w - 12;
        int badgeH = 20;
        int badgeY = y + (h - badgeH) / 2;
        int badgeBaseY = badgeY + (badgeH + ascent(false, szBadge) - descent(false, szBadge)) / 2;
        for (int i = badges.size() - 1; i >= 0; i--) {
            String b = badges.get(i);
            int bw = textWidth(b, false, szBadge) + 14;
            int bx = rightCursor - bw;
            if (bx < x + 140) {
                break;
            }
            boolean isSort = (i == badges.size() - 1) && cs.sortBy() != ChartStyle.SortBy.NONE;
            cv.fillRoundRect(bx, badgeY, bw, badgeH, 5, isSort ? (dark ? 0x1E3352 : 0xDBEAFE) : badgeBg);
            cv.drawText(b, bx + 7, badgeBaseY, false, szBadge, isSort ? accent : badgeTxt);
            rightCursor = bx - 6;
        }

        int titleCol = dark ? 0xEEF2F7 : 0x0F172A;
        int titleX = x + 14;
        int titleMaxW = Math.max(60, rightCursor - titleX - 8);
        int titleBaseY = y + (h + ascent(true, szTitle) - descent(true, szTitle)) / 2;
        cv.drawText(fitText(title, true, szTitle, titleMaxW), titleX, titleBaseY, true, szTitle, titleCol);

        cv.drawHLine(x + 1, x + w - 2, y + h, borderCol);
    }

    private static void drawLegendTable(Canvas cv, List<ChartRenderer.LegendRow> rows, int totalSeries, ChartStyle cs,
                                        boolean hasStats, String hLast, String hMean, String hMax,
                                        int x, int y, int w, int h,
                                        float szHead, float szRow, float szFoot,
                                        int swatchW, int swatchGap, int cellPadX, int colGap,
                                        int wLast, int wMean, int wMax,
                                        boolean dark, int plotBg, int text, int mutedText, int accent) {
        int borderCol = dark ? 0x2D333D : 0xDCE2EC;
        int headBg = dark ? 0x20252E : 0xF1F5F9;
        int zebraBg = dark ? 0x1B1F26 : 0xF8FAFC;
        int rowLine = dark ? 0x252B34 : 0xE9EEF5;
        int headTxt = dark ? 0x94A0B5 : 0x475569;
        int numTxt = dark ? 0xE8ECF4 : 0x0F172A;
        int dashTxt = dark ? 0x5B6474 : 0x94A3B8;

        cv.fillRoundRect(x, y, w, h, 3, plotBg);

        int rightMax = x + w - cellPadX;
        int rightMean = rightMax - wMax - colGap;
        int rightLast = rightMean - wMean - colGap;
        int labelX = x + cellPadX + swatchW + swatchGap;
        int labelMaxW = hasStats ? Math.max(40, (rightLast - wLast - colGap) - labelX)
                : Math.max(40, (x + w - cellPadX) - labelX);

        int curY = y + 1;
        if (hasStats) {
            cv.fillRect(x + 1, curY, w - 2, TABLE_HEAD_H, headBg, 255);
            int baseY = curY + (TABLE_HEAD_H + ascent(true, szHead) - descent(true, szHead)) / 2;
            cv.drawText("Серия", labelX, baseY, true, szHead, headTxt);
            cv.drawRight(hLast, rightLast, baseY, true, szHead, cs.sortBy() == ChartStyle.SortBy.LAST ? accent : headTxt);
            cv.drawRight(hMean, rightMean, baseY, true, szHead, cs.sortBy() == ChartStyle.SortBy.MEAN ? accent : headTxt);
            cv.drawRight(hMax, rightMax, baseY, true, szHead, cs.sortBy() == ChartStyle.SortBy.MAX ? accent : headTxt);
            curY += TABLE_HEAD_H;
            cv.drawHLine(x + 1, x + w - 2, curY, borderCol);
        }

        int ascRow = ascent(false, szRow);
        int descRow = descent(false, szRow);
        for (int i = 0; i < rows.size(); i++) {
            ChartRenderer.LegendRow r = rows.get(i);
            if (i % 2 == 1) {
                cv.fillRect(x + 1, curY + 1, w - 2, TABLE_ROW_H - 1, zebraBg, 255);
            }
            int midY = curY + TABLE_ROW_H / 2;
            int baseY = curY + (TABLE_ROW_H + ascRow - descRow) / 2;

            int sCol = r.colorRgb(text);
            if (r.dashed()) {
                for (int dx = 0; dx < swatchW; dx += 7) {
                    int segW = Math.min(4, swatchW - dx);
                    cv.fillRect(x + cellPadX + dx, midY - 1, segW, 2, sCol, 255);
                }
            } else {
                cv.fillRoundRect(x + cellPadX, midY - 2, swatchW, 4, 2, sCol);
            }

            cv.drawText(fitText(r.label(), false, szRow, labelMaxW), labelX, baseY, false, szRow, r.dashed() ? mutedText : text);

            if (hasStats) {
                if (r.hasStats()) {
                    cv.drawRight(r.last(), rightLast, baseY, false, szRow, cs.sortBy() == ChartStyle.SortBy.LAST ? numTxt : text);
                    cv.drawRight(r.mean(), rightMean, baseY, false, szRow, cs.sortBy() == ChartStyle.SortBy.MEAN ? numTxt : text);
                    cv.drawRight(r.max(), rightMax, baseY, false, szRow, cs.sortBy() == ChartStyle.SortBy.MAX ? numTxt : text);
                } else {
                    cv.drawRight("—", rightLast, baseY, false, szRow, dashTxt);
                    cv.drawRight("—", rightMean, baseY, false, szRow, dashTxt);
                    cv.drawRight("—", rightMax, baseY, false, szRow, dashTxt);
                }
            }

            curY += TABLE_ROW_H;
            if (i < rows.size() - 1 || rows.size() < totalSeries) {
                cv.drawHLine(x + 1, x + w - 2, curY, rowLine);
            }
        }

        if (rows.size() < totalSeries) {
            cv.fillRect(x + 1, curY + 1, w - 2, TABLE_FOOT_H - 1, headBg, 255);
            int footBaseY = curY + (TABLE_FOOT_H + ascent(false, szFoot) - descent(false, szFoot)) / 2;
            String note = "Показано " + rows.size() + " из " + totalSeries + " серий (лимит легенды)";
            cv.drawText(fitText(note, false, szFoot, Math.max(60, w - 2 * cellPadX)), x + cellPadX, footBaseY, false, szFoot, mutedText);
        }

        cv.drawRoundRect(x, y, w - 1, h - 1, 3, borderCol);
    }

    private static String pluralSeries(int n) {
        int m100 = Math.abs(n) % 100;
        int m10 = m100 % 10;
        if (m100 >= 11 && m100 <= 14) {
            return n + " серий";
        }
        return switch (m10) {
            case 1 -> n + " серия";
            case 2, 3, 4 -> n + " серии";
            default -> n + " серий";
        };
    }
}
