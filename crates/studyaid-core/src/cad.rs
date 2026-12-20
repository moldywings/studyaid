//! Measures exported CAD files, so a CAD project's size and holes are
//! checked by the app, not guessed from pictures.
//!
//! Native files from Fusion (.f3d), NX (.prt) and SolidWorks (.sldprt) are
//! closed formats that only those programs can open. Exported ones can be
//! read: an STL is a mesh of triangles (exact size and volume), and a STEP
//! file lists the part's vertices and surfaces (its size, and the diameters
//! of its cylindrical faces, which are the holes and bosses).

use std::collections::HashMap;

use serde::Serialize;

use crate::projects::{ProjectBrief, SpecCheck};

const MM_PER_IN: f64 = 25.4;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Diameter {
    pub diameter: f64,
    /// How many cylindrical faces have it (a hole is often split in two).
    pub faces: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CadMeasure {
    /// "stl" or "step".
    pub format: String,
    /// The units the numbers below are in: "mm", "in", or "" when the file
    /// doesn't say (STL).
    pub units: String,
    /// The bounding box, largest side first.
    pub size: [f64; 3],
    /// STL only: the enclosed volume and the surface area.
    pub volume: Option<f64>,
    pub area: Option<f64>,
    pub triangles: Option<usize>,
    /// STEP only: the faces of the solid, and the cylinders' diameters.
    pub faces: Option<usize>,
    pub diameters: Vec<Diameter>,
    /// Bodies in the file (STEP), when it says.
    pub solids: Option<usize>,
}

fn sorted_size(min: [f64; 3], max: [f64; 3]) -> [f64; 3] {
    let mut s = [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
    s.sort_by(|a, b| b.total_cmp(a));
    s
}

struct Bounds {
    min: [f64; 3],
    max: [f64; 3],
    any: bool,
}

impl Bounds {
    fn new() -> Self {
        Bounds { min: [f64::MAX; 3], max: [f64::MIN; 3], any: false }
    }
    fn add(&mut self, p: [f64; 3]) {
        if p.iter().any(|x| !x.is_finite()) {
            return;
        }
        self.any = true;
        for i in 0..3 {
            self.min[i] = self.min[i].min(p[i]);
            self.max[i] = self.max[i].max(p[i]);
        }
    }
}

/// Reads an STL file, binary or text.
pub fn measure_stl(bytes: &[u8]) -> Result<CadMeasure, String> {
    let mut tris: Vec<[[f64; 3]; 3]> = Vec::new();
    let binary_count = (bytes.len() >= 84).then(|| u32::from_le_bytes([bytes[80], bytes[81], bytes[82], bytes[83]]) as usize);
    if let Some(n) = binary_count.filter(|n| 84 + n * 50 == bytes.len()) {
        for t in 0..n {
            let at = 84 + t * 50 + 12;
            let f = |i: usize| f32::from_le_bytes([bytes[at + i * 4], bytes[at + i * 4 + 1], bytes[at + i * 4 + 2], bytes[at + i * 4 + 3]]) as f64;
            tris.push([[f(0), f(1), f(2)], [f(3), f(4), f(5)], [f(6), f(7), f(8)]]);
        }
    } else {
        let text = String::from_utf8_lossy(bytes);
        if !text.trim_start().to_ascii_lowercase().starts_with("solid") {
            return Err("this isn't an STL file".into());
        }
        let mut cur: Vec<[f64; 3]> = Vec::new();
        for line in text.lines() {
            let mut w = line.split_whitespace();
            if w.next() == Some("vertex") {
                let v: Vec<f64> = w.filter_map(|x| x.parse().ok()).collect();
                if v.len() == 3 {
                    cur.push([v[0], v[1], v[2]]);
                }
                if cur.len() == 3 {
                    tris.push([cur[0], cur[1], cur[2]]);
                    cur.clear();
                }
            }
        }
    }
    if tris.is_empty() {
        return Err("the STL file has no triangles".into());
    }
    let mut b = Bounds::new();
    let (mut volume, mut area) = (0.0, 0.0);
    for [a, p, c] in &tris {
        b.add(*a);
        b.add(*p);
        b.add(*c);
        // Signed volume of the tetrahedron from the origin.
        volume += (a[0] * (p[1] * c[2] - p[2] * c[1]) - a[1] * (p[0] * c[2] - p[2] * c[0]) + a[2] * (p[0] * c[1] - p[1] * c[0])) / 6.0;
        let u = [p[0] - a[0], p[1] - a[1], p[2] - a[2]];
        let v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
        let x = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
        area += (x[0] * x[0] + x[1] * x[1] + x[2] * x[2]).sqrt() / 2.0;
    }
    Ok(CadMeasure {
        format: "stl".into(),
        units: String::new(),
        size: sorted_size(b.min, b.max),
        volume: Some(volume.abs()),
        area: Some(area),
        triangles: Some(tris.len()),
        faces: None,
        diameters: vec![],
        solids: None,
    })
}

/// The numbers in a STEP entity's arguments, in order (ids like #12 skipped).
fn numbers(args: &str) -> Vec<f64> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut in_ref = false;
    let mut in_str = false;
    for ch in args.chars().chain(std::iter::once(',')) {
        if in_str {
            in_str = ch != '\'';
            continue;
        }
        match ch {
            '\'' => in_str = true,
            '#' => in_ref = true,
            '0'..='9' | '.' | '-' | '+' | 'E' | 'e' if !in_ref => cur.push(ch),
            '0'..='9' => {}
            _ => {
                if !cur.is_empty() {
                    if let Ok(x) = cur.trim_end_matches('.').parse::<f64>() {
                        out.push(x);
                    }
                    cur.clear();
                }
                in_ref = false;
            }
        }
    }
    out
}

fn refs(args: &str) -> Vec<u64> {
    let mut out = Vec::new();
    let mut it = args.char_indices().peekable();
    while let Some((i, ch)) = it.next() {
        if ch == '#' {
            let digits: String = args[i + 1..].chars().take_while(|c| c.is_ascii_digit()).collect();
            if let Ok(n) = digits.parse() {
                out.push(n);
            }
        }
    }
    out
}

/// Reads a STEP (ISO 10303-21) file's size and cylinders. Sizes are given in
/// millimeters or inches, whichever the file uses.
pub fn measure_step(text: &str) -> Result<CadMeasure, String> {
    if !text.trim_start().starts_with("ISO-10303-21") {
        return Err("this isn't a STEP file".into());
    }
    let data = text.split_once("DATA;").map_or(text, |(_, d)| d);
    let mut points: HashMap<u64, [f64; 3]> = HashMap::new();
    let mut vertices: Vec<u64> = Vec::new();
    let mut radii: Vec<f64> = Vec::new();
    let (mut faces, mut solids) = (0usize, 0usize);
    let upper = text.to_ascii_uppercase();
    let scale_to_mm = if upper.contains("'INCH'") {
        MM_PER_IN
    } else if upper.contains("SI_UNIT(.MILLI.,.METRE.)") || upper.contains("SI_UNIT(.MILLI., .METRE.)") {
        1.0
    } else if upper.contains("SI_UNIT(.CENTI.,.METRE.)") {
        10.0
    } else if upper.contains("SI_UNIT($,.METRE.)") || upper.contains("SI_UNIT(*,.METRE.)") {
        1000.0
    } else {
        1.0
    };
    for stmt in data.split(';') {
        let stmt = stmt.trim();
        let Some(rest) = stmt.strip_prefix('#') else { continue };
        let Some((id, body)) = rest.split_once('=') else { continue };
        let Ok(id) = id.trim().parse::<u64>() else { continue };
        let body = body.trim();
        let Some(open) = body.find('(') else { continue };
        let name = body[..open].trim().to_ascii_uppercase();
        let args = &body[open..];
        match name.as_str() {
            "CARTESIAN_POINT" => {
                let n = numbers(args);
                if n.len() >= 2 {
                    points.insert(id, [n[0], n[1], n.get(2).copied().unwrap_or(0.0)]);
                }
            }
            "VERTEX_POINT" => vertices.extend(refs(args).first()),
            "CYLINDRICAL_SURFACE" => {
                if let Some(r) = numbers(args).last() {
                    if *r > 0.0 {
                        radii.push(*r);
                    }
                }
            }
            "ADVANCED_FACE" | "FACE_SURFACE" => faces += 1,
            "MANIFOLD_SOLID_BREP" | "BREP_WITH_VOIDS" => solids += 1,
            _ => {}
        }
    }
    let mut b = Bounds::new();
    for v in &vertices {
        if let Some(p) = points.get(v) {
            b.add(*p);
        }
    }
    if !b.any {
        for p in points.values() {
            b.add(*p);
        }
    }
    if !b.any {
        return Err("no geometry was found in the STEP file".into());
    }
    let inches = scale_to_mm == MM_PER_IN;
    let to_units = |x: f64| if inches { x } else { x * scale_to_mm };
    let mut size = sorted_size(b.min, b.max);
    for s in &mut size {
        *s = to_units(*s);
    }
    let mut diameters: Vec<Diameter> = Vec::new();
    for r in radii {
        let d = to_units(2.0 * r);
        match diameters.iter_mut().find(|x| (x.diameter - d).abs() <= 1e-3 * d.max(1.0)) {
            Some(x) => x.faces += 1,
            None => diameters.push(Diameter { diameter: d, faces: 1 }),
        }
    }
    diameters.sort_by(|a, b| a.diameter.total_cmp(&b.diameter));
    Ok(CadMeasure {
        format: "step".into(),
        units: if inches { "in".into() } else { "mm".into() },
        size,
        volume: None,
        area: None,
        triangles: None,
        faces: Some(faces),
        diameters,
        solids: (solids > 0).then_some(solids),
    })
}

/// Measures an exported CAD file by its extension.
pub fn measure(name: &str, bytes: &[u8]) -> Result<CadMeasure, String> {
    let ext = name.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase()).unwrap_or_default();
    match ext.as_str() {
        "stl" => measure_stl(bytes),
        "step" | "stp" => measure_step(&String::from_utf8_lossy(bytes)),
        _ => Err(format!("{name} isn't an STL or STEP file")),
    }
}

fn num(x: f64) -> String {
    let r = (x * 100.0).round() / 100.0;
    if r.fract() == 0.0 {
        format!("{}", r as i64)
    } else {
        format!("{r}")
    }
}

/// Converts a measurement into the brief's units. STL files don't say what
/// units they're in, so a size about 25.4 times off is taken as the other unit.
fn in_units(m: &CadMeasure, units: &str, expect: f64) -> (f64, Option<String>) {
    let want_in = units == "in";
    match (m.units.as_str(), want_in) {
        ("mm", true) => (1.0 / MM_PER_IN, None),
        ("in", false) => (MM_PER_IN, None),
        ("", _) if expect > 0.0 && m.size[0] > 0.0 => {
            let ratio = m.size[0] / expect;
            if (ratio / MM_PER_IN - 1.0).abs() < 0.08 {
                (1.0 / MM_PER_IN, Some("the STL looks like it's in millimeters".into()))
            } else if (ratio * MM_PER_IN - 1.0).abs() < 0.08 {
                (MM_PER_IN, Some("the STL looks like it's in inches".into()))
            } else {
                (1.0, None)
            }
        }
        _ => (1.0, None),
    }
}

/// Checks a measured part against the brief's overall size and holes. The
/// part may be modeled in any orientation, so sides are compared largest to
/// largest. Tolerance: the larger of 0.5 mm (0.02 in) and 1%.
pub fn check_against(brief: &ProjectBrief, m: &CadMeasure, file: &str) -> Vec<SpecCheck> {
    let mut out = Vec::new();
    let u = if brief.units == "in" { "in" } else { "mm" };
    let abs_tol: f64 = if u == "in" { 0.02 } else { 0.5 };
    let tol = |x: f64| abs_tol.max(0.01 * x.abs());
    let source = format!("measured from {file}");
    if let Some(e) = &brief.envelope {
        let mut want = [e.length, e.width, e.height];
        want.sort_by(|a, b| b.total_cmp(a));
        let (k, note) = in_units(m, u, want[0]);
        let got: Vec<f64> = m.size.iter().map(|s| s * k).collect();
        let ok = (0..3).all(|i| (got[i] - want[i]).abs() <= tol(want[i]));
        let approx = m.format == "step";
        let mut notes: Vec<String> = note.into_iter().collect();
        if approx && !ok {
            notes.push("from the STEP file's corners; a part with round outer edges can measure a little small, so export an STL to check exactly".into());
        }
        out.push(SpecCheck {
            feature: "Overall size".into(),
            expected: format!("{} × {} × {} {u}", num(want[0]), num(want[1]), num(want[2])),
            found: format!("{} × {} × {} {u}", num(got[0]), num(got[1]), num(got[2])),
            ok,
            source: source.clone(),
            note: notes.join("; "),
        });
    }
    if m.format == "step" {
        let k = in_units(m, u, 0.0).0;
        for h in &brief.holes {
            let found = m.diameters.iter().find(|d| (d.diameter * k - h.diameter).abs() <= tol(h.diameter).min(if u == "in" { 0.005 } else { 0.1 }));
            out.push(SpecCheck {
                feature: format!("Ø{} hole{}", num(h.diameter), if h.count == 1 { String::new() } else { format!(" ×{}", h.count) }),
                expected: format!("Ø{} {u}", num(h.diameter)),
                found: match found {
                    Some(d) => format!("Ø{} {u} ({} cylindrical face{})", num(d.diameter * k), d.faces, if d.faces == 1 { "" } else { "s" }),
                    None => {
                        let all: Vec<String> = m.diameters.iter().take(8).map(|d| format!("Ø{}", num(d.diameter * k))).collect();
                        if all.is_empty() { "no round holes".into() } else { format!("none; diameters found: {}", all.join(", ")) }
                    }
                },
                ok: found.is_some(),
                source: source.clone(),
                note: if found.is_some() { "the diameter is there; count the holes in the screenshots".into() } else { String::new() },
            });
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::projects::{Envelope, HoleSpec};

    /// A 20 × 10 × 5 box as 12 triangles.
    fn box_stl(binary: bool) -> Vec<u8> {
        let (x, y, z) = (20.0f32, 10.0f32, 5.0f32);
        let v = [[0., 0., 0.], [x, 0., 0.], [x, y, 0.], [0., y, 0.], [0., 0., z], [x, 0., z], [x, y, z], [0., y, z]];
        let f = [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7]];
        if binary {
            let mut out = vec![0u8; 80];
            out.extend((f.len() as u32).to_le_bytes());
            for t in f {
                out.extend([0u8; 12]);
                for i in t {
                    for c in v[i] {
                        out.extend((c as f32).to_le_bytes());
                    }
                }
                out.extend([0u8; 2]);
            }
            out
        } else {
            let mut s = String::from("solid box\n");
            for t in f {
                s.push_str("facet normal 0 0 0\nouter loop\n");
                for i in t {
                    s.push_str(&format!("vertex {} {} {}\n", v[i][0], v[i][1], v[i][2]));
                }
                s.push_str("endloop\nendfacet\n");
            }
            s.push_str("endsolid box\n");
            s.into_bytes()
        }
    }

    #[test]
    fn stl_size_and_volume() {
        for binary in [true, false] {
            let m = measure("part.stl", &box_stl(binary)).unwrap();
            assert_eq!(m.size, [20.0, 10.0, 5.0]);
            assert!((m.volume.unwrap() - 1000.0).abs() < 1e-6);
            assert!((m.area.unwrap() - 700.0).abs() < 1e-6);
            assert_eq!(m.triangles, Some(12));
        }
        assert!(measure("x.stl", b"hello").is_err());
    }

    const STEP: &str = "ISO-10303-21;\nHEADER;\nENDSEC;\nDATA;\n#1=CARTESIAN_POINT('',(0.,0.,0.));\n#2=CARTESIAN_POINT('',(1.,0.5,0.25));\n#3=CARTESIAN_POINT('',(99.,99.,99.));\n#4=VERTEX_POINT('',#1);\n#5=VERTEX_POINT('',#2);\n#6=CYLINDRICAL_SURFACE('',#9,0.125);\n#7=CYLINDRICAL_SURFACE('',#9,0.125);\n#8=CYLINDRICAL_SURFACE('',#9,\n  0.25);\n#10=ADVANCED_FACE('',(#11),#6,.T.);\n#12=MANIFOLD_SOLID_BREP('Part',#13);\n#20=( LENGTH_UNIT() NAMED_UNIT(*) CONVERSION_BASED_UNIT('INCH',#21) );\nENDSEC;\nEND-ISO-10303-21;\n";

    #[test]
    fn step_size_units_and_holes() {
        let m = measure("part.STEP", STEP.as_bytes()).unwrap();
        assert_eq!(m.units, "in");
        assert_eq!(m.size, [1.0, 0.5, 0.25]);
        assert_eq!(m.diameters, vec![Diameter { diameter: 0.25, faces: 2 }, Diameter { diameter: 0.5, faces: 1 }]);
        assert_eq!(m.faces, Some(1));
        assert_eq!(m.solids, Some(1));

        // The brief in millimeters: converted.
        let brief = ProjectBrief {
            units: "mm".into(),
            envelope: Some(Envelope { length: 6.35, width: 25.4, height: 12.7 }),
            holes: vec![HoleSpec { diameter: 6.35, count: 2 }, HoleSpec { diameter: 3.0, count: 1 }],
            ..Default::default()
        };
        let c = check_against(&brief, &m, "part.STEP");
        assert_eq!(c.len(), 3);
        assert!(c[0].ok, "{:?}", c[0]);
        assert!(c[1].ok, "{:?}", c[1]);
        assert!(!c[2].ok);
        assert!(c[2].found.contains("Ø6.35"));

        // An STL drawn in millimeters for an inch brief is recognized.
        let stl = measure("p.stl", &box_stl(true)).unwrap();
        let inch = ProjectBrief {
            units: "in".into(),
            envelope: Some(Envelope { length: 20.0 / 25.4, width: 10.0 / 25.4, height: 5.0 / 25.4 }),
            ..Default::default()
        };
        let c = check_against(&inch, &stl, "p.stl");
        assert!(c[0].ok && c[0].note.contains("millimeters"), "{:?}", c[0]);
        let wrong = ProjectBrief { envelope: Some(Envelope { length: 30.0, width: 10.0, height: 5.0 }), ..Default::default() };
        assert!(!check_against(&wrong, &stl, "p.stl")[0].ok);
    }
}
