//! Single-stroke handwriting recognition (Graffiti style), on the device.
//!
//! The method is Protractor (Li, 2010), a closed-form variant of the $1
//! recogniser: resample the stroke to a fixed number of points, centre it,
//! scale it to unit length as a vector, and score it against each template
//! by the cosine of the angle between the two vectors after the best small
//! rotation. Rotation is limited to MAX_ROTATION: Graffiti tells several
//! strokes apart only by their direction (space, backspace and the
//! downstroke for "i" are the same line), so full rotation invariance
//! would merge them.

pub type Point = (f32, f32);

const N: usize = 32;
const MAX_ROTATION: f32 = 0.40; // radians, about 23 degrees
/// A stroke scoring below this against every template is not a character.
const MIN_SCORE: f32 = 0.80;
/// A stroke whose longest side is under this many pixels is a tap.
const TAP_SIZE: f32 = 18.0;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Zone {
    Letters,
    Digits,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Glyph {
    /// A template's name: a character, or "space", "back", "shift".
    Named(&'static str),
    Tap,
    Unknown,
}

pub struct Template {
    pub name: &'static str,
    letters: bool,
    digits: bool,
    /// The stroke as drawn (unit box), for showing a reference card.
    pub path: Vec<Point>,
    vector: [Point; N],
}

pub struct Recogniser {
    pub templates: Vec<Template>,
}

fn path_length(p: &[Point]) -> f32 {
    p.windows(2).map(|w| ((w[1].0 - w[0].0).powi(2) + (w[1].1 - w[0].1).powi(2)).sqrt()).sum()
}

/// N points evenly spaced along the path.
fn resample(p: &[Point]) -> [Point; N] {
    let mut out = [p[0]; N];
    let total = path_length(p);
    if total <= 0.0 {
        return out;
    }
    let step = total / (N - 1) as f32;
    let (mut k, mut travelled, mut prev) = (1, 0.0, p[0]);
    let mut i = 1;
    while i < p.len() && k < N {
        let d = ((p[i].0 - prev.0).powi(2) + (p[i].1 - prev.1).powi(2)).sqrt();
        if d > 0.0 && travelled + d >= step {
            let t = (step - travelled) / d;
            prev = (prev.0 + t * (p[i].0 - prev.0), prev.1 + t * (p[i].1 - prev.1));
            out[k] = prev;
            k += 1;
            travelled = 0.0;
        } else {
            travelled += d;
            prev = p[i];
            i += 1;
        }
    }
    for slot in out.iter_mut().skip(k) {
        *slot = p[p.len() - 1];
    }
    out
}

/// Centre on the centroid and scale to unit length as a 2N-vector.
fn vectorise(p: &[Point]) -> [Point; N] {
    let mut v = resample(p);
    let (cx, cy) = v.iter().fold((0.0, 0.0), |a, q| (a.0 + q.0 / N as f32, a.1 + q.1 / N as f32));
    let mut mag = 0.0;
    for q in v.iter_mut() {
        *q = (q.0 - cx, q.1 - cy);
        mag += q.0 * q.0 + q.1 * q.1;
    }
    let mag = mag.sqrt().max(1e-6);
    for q in v.iter_mut() {
        *q = (q.0 / mag, q.1 / mag);
    }
    v
}

/// Cosine similarity after the best rotation within the allowed range.
fn similarity(t: &[Point; N], g: &[Point; N]) -> f32 {
    let (mut a, mut b) = (0.0, 0.0);
    for i in 0..N {
        a += t[i].0 * g[i].0 + t[i].1 * g[i].1;
        b += t[i].0 * g[i].1 - t[i].1 * g[i].0;
    }
    let angle = b.atan2(a).clamp(-MAX_ROTATION, MAX_ROTATION);
    a * angle.cos() + b * angle.sin()
}

/// A smooth curve through the control points (Catmull-Rom), broken at the
/// points marked as corners.
fn smooth(points: &[(Point, bool)]) -> Vec<Point> {
    let mut out = vec![points[0].0];
    let mut start = 0;
    for end in 1..points.len() {
        if !points[end].1 && end != points.len() - 1 {
            continue;
        }
        let seg: Vec<Point> = points[start..=end].iter().map(|p| p.0).collect();
        for i in 0..seg.len() - 1 {
            let p0 = seg[i.saturating_sub(1)];
            let (p1, p2) = (seg[i], seg[i + 1]);
            let p3 = seg[(i + 2).min(seg.len() - 1)];
            let steps = if seg.len() == 2 { 1 } else { 8 };
            for s in 1..=steps {
                let t = s as f32 / steps as f32;
                let f = |a: f32, b: f32, c: f32, d: f32| {
                    0.5 * (2.0 * b + (c - a) * t + (2.0 * a - 5.0 * b + 4.0 * c - d) * t * t + (3.0 * b - a - 3.0 * c + d) * t * t * t)
                };
                out.push((f(p0.0, p1.0, p2.0, p3.0), f(p0.1, p1.1, p2.1, p3.1)));
            }
        }
        start = end;
    }
    out
}

impl Recogniser {
    /// The built-in alphabet.
    pub fn builtin() -> Self {
        Self::parse(include_str!("../assets/graffiti.txt")).expect("built-in templates are valid")
    }

    pub fn parse(text: &'static str) -> Result<Self, String> {
        let mut r = Recogniser { templates: Vec::new() };
        r.add(text)?;
        Ok(r)
    }

    /// Add the templates in `text` (same format as the built-in file).
    /// Nothing is added if any line is bad.
    pub fn add(&mut self, text: &'static str) -> Result<usize, String> {
        let mut templates = Vec::new();
        for (n, line) in text.lines().enumerate() {
            let line = line.trim();
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            let bad = |what: &str| format!("line {}: {what}", n + 1);
            let mut words = line.split_whitespace();
            let name = words.next().ok_or_else(|| bad("no name"))?;
            let set = words.next().ok_or_else(|| bad("no set"))?;
            let (letters, digits) = match set {
                "L" => (true, false),
                "D" => (false, true),
                "*" => (true, true),
                _ => return Err(bad("set must be L, D or *")),
            };
            let mut points = Vec::new();
            for w in words {
                let corner = w.ends_with('!');
                let (x, y) = w.trim_end_matches('!').split_once(',').ok_or_else(|| bad("points are x,y"))?;
                let num = |s: &str| s.parse::<f32>().map_err(|_| bad("bad number"));
                points.push(((num(x)?, num(y)?), corner));
            }
            if points.len() < 2 {
                return Err(bad("a stroke needs at least two points"));
            }
            let path = smooth(&points);
            templates.push(Template { name, letters, digits, vector: vectorise(&path), path });
        }
        let added = templates.len();
        self.templates.extend(templates);
        Ok(added)
    }

    /// A stroke as drawn, written as a template line for `name`: scaled
    /// into a unit box (keeping its proportions) and thinned to N points.
    pub fn template_line(name: &str, zone: Zone, stroke: &[Point]) -> Option<String> {
        if stroke.len() < 2 || name.is_empty() || name.contains(char::is_whitespace) {
            return None;
        }
        let (mut x0, mut y0, mut x1, mut y1) = (f32::MAX, f32::MAX, f32::MIN, f32::MIN);
        for p in stroke {
            x0 = x0.min(p.0);
            y0 = y0.min(p.1);
            x1 = x1.max(p.0);
            y1 = y1.max(p.1);
        }
        let size = (x1 - x0).max(y1 - y0);
        if size < TAP_SIZE {
            return None;
        }
        let set = if zone == Zone::Letters { "L" } else { "D" };
        let mut line = format!("{name} {set}");
        for p in resample(stroke) {
            line.push_str(&format!(" {:.3},{:.3}", (p.0 - x0) / size, (p.1 - y0) / size));
        }
        Some(line)
    }

    /// Best matches for a stroke in a zone, best first: (name, score).
    pub fn rank(&self, stroke: &[Point], zone: Zone) -> Vec<(&'static str, f32)> {
        let v = vectorise(stroke);
        let mut best: Vec<(&'static str, f32)> = Vec::new();
        for t in &self.templates {
            if !(if zone == Zone::Letters { t.letters } else { t.digits }) {
                continue;
            }
            let s = similarity(&t.vector, &v);
            match best.iter_mut().find(|b| b.0 == t.name) {
                Some(b) => b.1 = b.1.max(s),
                None => best.push((t.name, s)),
            }
        }
        best.sort_by(|a, b| b.1.total_cmp(&a.1));
        best
    }

    pub fn recognise(&self, stroke: &[Point], zone: Zone) -> Glyph {
        if stroke.is_empty() {
            return Glyph::Unknown;
        }
        let (mut x0, mut y0, mut x1, mut y1) = (f32::MAX, f32::MAX, f32::MIN, f32::MIN);
        for p in stroke {
            x0 = x0.min(p.0);
            y0 = y0.min(p.1);
            x1 = x1.max(p.0);
            y1 = y1.max(p.1);
        }
        if (x1 - x0).max(y1 - y0) < TAP_SIZE {
            return Glyph::Tap;
        }
        match self.rank(stroke, zone).first() {
            Some(&(name, score)) if score >= MIN_SCORE => Glyph::Named(name),
            _ => Glyph::Unknown,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Deterministic pseudo-random numbers in -1..1.
    struct Rng(u64);
    impl Rng {
        fn next(&mut self) -> f32 {
            self.0 = self.0.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            ((self.0 >> 40) as f32 / (1u64 << 23) as f32) - 1.0
        }
    }

    /// A template drawn by a shaky hand: scaled to pixels, stretched,
    /// tilted, with low-frequency wobble.
    fn scribble(path: &[Point], rng: &mut Rng) -> Vec<Point> {
        let size = 180.0 + 80.0 * rng.next();
        let (sx, sy) = (1.0 + 0.18 * rng.next(), 1.0 + 0.18 * rng.next());
        let tilt = 0.17 * rng.next(); // up to about 10 degrees
        let (wob_a, wob_b, phase) = (0.05 * rng.next(), 0.05 * rng.next(), 3.0 * rng.next());
        let dense = resample(path);
        dense
            .iter()
            .enumerate()
            .map(|(i, p)| {
                let t = i as f32 / N as f32 * 6.28;
                let x = p.0 * sx + wob_a * (t * 1.5 + phase).sin();
                let y = p.1 * sy + wob_b * (t * 2.0 + phase).cos();
                let (c, s) = (tilt.cos(), tilt.sin());
                (400.0 + size * (x * c - y * s), 300.0 + size * (x * s + y * c))
            })
            .collect()
    }

    #[test]
    fn every_template_is_recognised_as_itself() {
        let r = Recogniser::builtin();
        assert!(r.templates.len() >= 40);
        for t in &r.templates {
            for zone in [Zone::Letters, Zone::Digits] {
                if (zone == Zone::Letters && !t.letters) || (zone == Zone::Digits && !t.digits) {
                    continue;
                }
                let px: Vec<Point> = t.path.iter().map(|p| (100.0 + 200.0 * p.0, 50.0 + 200.0 * p.1)).collect();
                assert_eq!(r.recognise(&px, zone), Glyph::Named(t.name));
            }
        }
    }

    #[test]
    fn templates_are_well_separated() {
        // The nearest different character must not score close to a perfect match.
        let r = Recogniser::builtin();
        let mut worst = (0.0, "", "");
        for t in &r.templates {
            let zone = if t.letters { Zone::Letters } else { Zone::Digits };
            for (name, score) in r.rank(&t.path, zone) {
                if name != t.name && score > worst.0 {
                    worst = (score, t.name, name);
                }
            }
        }
        eprintln!("closest pair: {} / {} at {:.3}", worst.1, worst.2, worst.0);
        // u and v are the closest pair (about 0.93); the shaky-stroke test
        // below is the real check that such pairs stay apart.
        assert!(worst.0 < 0.95, "{} and {} are too alike ({:.3})", worst.1, worst.2, worst.0);
    }

    #[test]
    fn shaky_strokes_are_still_recognised() {
        let r = Recogniser::builtin();
        let mut rng = Rng(42);
        let (mut total, mut wrong) = (0, Vec::new());
        for t in &r.templates {
            let zone = if t.letters { Zone::Letters } else { Zone::Digits };
            for _ in 0..40 {
                total += 1;
                let got = r.recognise(&scribble(&t.path, &mut rng), zone);
                if got != Glyph::Named(t.name) {
                    wrong.push((t.name, got));
                }
            }
        }
        eprintln!("{} of {total} shaky strokes misread: {:?}", wrong.len(), &wrong[..wrong.len().min(30)]);
        assert!(wrong.len() * 100 <= total, "more than 1% misread");
    }

    #[test]
    fn a_taught_stroke_is_recognised_afterwards() {
        let mut r = Recogniser::builtin();
        // Somebody's "k": down the stem, back up half way, out and in.
        let mine: Vec<Point> = [(0.0, 0.0), (0.0, 1.0), (0.0, 0.5), (0.6, 0.1), (0.0, 0.5), (0.6, 1.0)]
            .windows(2)
            .flat_map(|w| (0..20).map(move |i| (100.0 + 150.0 * (w[0].0 + (w[1].0 - w[0].0) * i as f32 / 20.0), 100.0 + 150.0 * (w[0].1 + (w[1].1 - w[0].1) * i as f32 / 20.0))))
            .collect();
        assert_ne!(r.recognise(&mine, Zone::Letters), Glyph::Named("k"));
        let line = Recogniser::template_line("k", Zone::Letters, &mine).unwrap();
        assert!(line.starts_with("k L "));
        assert_eq!(r.add(Box::leak(line.into_boxed_str())), Ok(1));
        assert_eq!(r.recognise(&mine, Zone::Letters), Glyph::Named("k"));
        // The same shape drawn elsewhere, larger.
        let again: Vec<Point> = mine.iter().map(|p| (500.0 + 1.7 * p.0, 20.0 + 1.7 * p.1)).collect();
        assert_eq!(r.recognise(&again, Zone::Letters), Glyph::Named("k"));
        assert!(r.add("z Q 0,0 1,1").is_err());
        assert_eq!(Recogniser::template_line("k", Zone::Letters, &[(1.0, 1.0), (2.0, 2.0)]), None);
    }

    #[test]
    fn direction_matters_and_taps_are_taps() {
        let r = Recogniser::builtin();
        let line = |a: Point, b: Point| (0..=20).map(|i| (a.0 + (b.0 - a.0) * i as f32 / 20.0, a.1 + (b.1 - a.1) * i as f32 / 20.0)).collect::<Vec<_>>();
        assert_eq!(r.recognise(&line((100.0, 200.0), (300.0, 205.0)), Zone::Letters), Glyph::Named("space"));
        assert_eq!(r.recognise(&line((300.0, 200.0), (100.0, 195.0)), Zone::Letters), Glyph::Named("back"));
        assert_eq!(r.recognise(&line((200.0, 100.0), (205.0, 300.0)), Zone::Letters), Glyph::Named("i"));
        assert_eq!(r.recognise(&line((200.0, 300.0), (195.0, 100.0)), Zone::Letters), Glyph::Named("shift"));
        assert_eq!(r.recognise(&line((200.0, 100.0), (205.0, 300.0)), Zone::Digits), Glyph::Named("1"));
        // There is deliberately no stroke for "send": a misread stroke must
        // not be able to send a half-written prompt.
        assert!(r.templates.iter().all(|t| t.name != "enter"));
        assert_eq!(r.recognise(&[(50.0, 50.0), (52.0, 51.0), (51.0, 53.0)], Zone::Letters), Glyph::Tap);
    }
}
