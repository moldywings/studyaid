//! A small calculator for templated problems: answer formulas such as
//! `d / t` or `sqrt(a^2 + b^2)`, conditions such as `b^2 - 4*a*c >= 0`, and
//! numeric answers typed by the student (`3/4`, `2.5e3`, `sqrt(2)`).
//!
//! Supported: numbers, variables, `+ - * / ^ %`, parentheses, unary minus,
//! comparisons (`< <= > >= == !=`, giving 1 or 0), `and`, `or`, `not`, the
//! constants `pi` and `e`, and the functions listed in [`call`]. Angles are in
//! radians, with `sind`/`cosd`/`tand` for degrees.

use std::collections::HashMap;

#[derive(Debug, Clone, PartialEq)]
enum Tok {
    Num(f64),
    Name(String),
    Op(&'static str),
    LParen,
    RParen,
    Comma,
}

fn tokenize(src: &str) -> Result<Vec<Tok>, String> {
    let chars: Vec<char> = src.chars().collect();
    let mut out = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if c.is_whitespace() {
            i += 1;
            continue;
        }
        if c.is_ascii_digit() || (c == '.' && chars.get(i + 1).is_some_and(|d| d.is_ascii_digit()))
        {
            let start = i;
            while i < chars.len() && (chars[i].is_ascii_digit() || chars[i] == '.') {
                i += 1;
            }
            // Exponent, as in 2.5e3 or 1e-4. A bare `e` after a number is the
            // constant only when no digits follow.
            if i < chars.len() && (chars[i] == 'e' || chars[i] == 'E') {
                let mut j = i + 1;
                if j < chars.len() && (chars[j] == '+' || chars[j] == '-') {
                    j += 1;
                }
                if j < chars.len() && chars[j].is_ascii_digit() {
                    while j < chars.len() && chars[j].is_ascii_digit() {
                        j += 1;
                    }
                    i = j;
                }
            }
            let text: String = chars[start..i].iter().collect();
            let n: f64 = text
                .parse()
                .map_err(|_| format!("\"{text}\" isn't a number"))?;
            out.push(Tok::Num(n));
            continue;
        }
        if c.is_alphabetic() || c == '_' {
            let start = i;
            while i < chars.len() && (chars[i].is_alphanumeric() || chars[i] == '_') {
                i += 1;
            }
            out.push(Tok::Name(chars[start..i].iter().collect()));
            continue;
        }
        let two: String = chars[i..(i + 2).min(chars.len())].iter().collect();
        let op2 = match two.as_str() {
            "<=" => Some("<="),
            ">=" => Some(">="),
            "==" => Some("=="),
            "!=" => Some("!="),
            "**" => Some("^"),
            "&&" => Some("and"),
            "||" => Some("or"),
            _ => None,
        };
        if let Some(op) = op2 {
            out.push(Tok::Op(op));
            i += 2;
            continue;
        }
        let tok = match c {
            '+' => Tok::Op("+"),
            '-' | '−' => Tok::Op("-"),
            '*' | '×' | '·' => Tok::Op("*"),
            '/' | '÷' => Tok::Op("/"),
            '^' => Tok::Op("^"),
            '%' => Tok::Op("%"),
            '<' => Tok::Op("<"),
            '>' => Tok::Op(">"),
            '=' => Tok::Op("=="),
            '!' => Tok::Op("not"),
            '(' | '[' => Tok::LParen,
            ')' | ']' => Tok::RParen,
            ',' => Tok::Comma,
            'π' => Tok::Name("pi".into()),
            _ => return Err(format!("unexpected \"{c}\"")),
        };
        out.push(tok);
        i += 1;
    }
    Ok(out)
}

/// A parsed expression.
#[derive(Debug, Clone, PartialEq)]
pub enum Expr {
    Num(f64),
    Var(String),
    Neg(Box<Expr>),
    Not(Box<Expr>),
    Bin(&'static str, Box<Expr>, Box<Expr>),
    Call(String, Vec<Expr>),
}

struct Parser {
    toks: Vec<Tok>,
    pos: usize,
}

impl Parser {
    fn peek(&self) -> Option<&Tok> {
        self.toks.get(self.pos)
    }

    fn next(&mut self) -> Option<Tok> {
        let t = self.toks.get(self.pos).cloned();
        self.pos += 1;
        t
    }

    fn is_op(&self, ops: &[&str]) -> Option<&'static str> {
        match self.peek() {
            Some(Tok::Op(o)) if ops.contains(o) => Some(o),
            Some(Tok::Name(n)) if (n == "and" || n == "or") && ops.contains(&n.as_str()) => {
                Some(if n == "and" { "and" } else { "or" })
            }
            _ => None,
        }
    }

    fn or(&mut self) -> Result<Expr, String> {
        let mut left = self.and()?;
        while self.is_op(&["or"]).is_some() {
            self.pos += 1;
            left = Expr::Bin("or", Box::new(left), Box::new(self.and()?));
        }
        Ok(left)
    }

    fn and(&mut self) -> Result<Expr, String> {
        let mut left = self.not()?;
        while self.is_op(&["and"]).is_some() {
            self.pos += 1;
            left = Expr::Bin("and", Box::new(left), Box::new(self.not()?));
        }
        Ok(left)
    }

    fn not(&mut self) -> Result<Expr, String> {
        let is_not = matches!(self.peek(), Some(Tok::Op("not")))
            || matches!(self.peek(), Some(Tok::Name(n)) if n == "not");
        if is_not {
            self.pos += 1;
            return Ok(Expr::Not(Box::new(self.not()?)));
        }
        self.compare()
    }

    fn compare(&mut self) -> Result<Expr, String> {
        let mut left = self.sum()?;
        while let Some(op) = self.is_op(&["<", "<=", ">", ">=", "==", "!="]) {
            self.pos += 1;
            left = Expr::Bin(op, Box::new(left), Box::new(self.sum()?));
        }
        Ok(left)
    }

    fn sum(&mut self) -> Result<Expr, String> {
        let mut left = self.product()?;
        while let Some(op) = self.is_op(&["+", "-"]) {
            self.pos += 1;
            left = Expr::Bin(op, Box::new(left), Box::new(self.product()?));
        }
        Ok(left)
    }

    fn product(&mut self) -> Result<Expr, String> {
        let mut left = self.unary()?;
        loop {
            if let Some(op) = self.is_op(&["*", "/", "%"]) {
                self.pos += 1;
                left = Expr::Bin(op, Box::new(left), Box::new(self.unary()?));
            } else if matches!(self.peek(), Some(Tok::Num(_) | Tok::Name(_) | Tok::LParen))
                && !matches!(self.peek(), Some(Tok::Name(n)) if n == "and" || n == "or" || n == "not")
            {
                // Implicit multiplication: 2x, 3(a+b), 2pi.
                left = Expr::Bin("*", Box::new(left), Box::new(self.unary()?));
            } else {
                return Ok(left);
            }
        }
    }

    fn unary(&mut self) -> Result<Expr, String> {
        match self.is_op(&["-", "+"]) {
            Some("-") => {
                self.pos += 1;
                Ok(Expr::Neg(Box::new(self.unary()?)))
            }
            Some(_) => {
                self.pos += 1;
                self.unary()
            }
            None => self.power(),
        }
    }

    fn power(&mut self) -> Result<Expr, String> {
        let base = self.atom()?;
        if self.is_op(&["^"]).is_some() {
            self.pos += 1;
            // Right-associative, and -x^2 means -(x^2), so the exponent may
            // carry its own sign.
            let exp = self.unary()?;
            return Ok(Expr::Bin("^", Box::new(base), Box::new(exp)));
        }
        Ok(base)
    }

    fn atom(&mut self) -> Result<Expr, String> {
        match self.next() {
            Some(Tok::Num(n)) => Ok(Expr::Num(n)),
            Some(Tok::Name(name)) => {
                if matches!(self.peek(), Some(Tok::LParen)) {
                    self.pos += 1;
                    let mut args = Vec::new();
                    if !matches!(self.peek(), Some(Tok::RParen)) {
                        loop {
                            args.push(self.or()?);
                            if matches!(self.peek(), Some(Tok::Comma)) {
                                self.pos += 1;
                            } else {
                                break;
                            }
                        }
                    }
                    if self.next() != Some(Tok::RParen) {
                        return Err(format!("missing \")\" after {name}(…"));
                    }
                    Ok(Expr::Call(name, args))
                } else {
                    Ok(Expr::Var(name))
                }
            }
            Some(Tok::LParen) => {
                let e = self.or()?;
                if self.next() != Some(Tok::RParen) {
                    return Err("missing \")\"".into());
                }
                Ok(e)
            }
            Some(t) => Err(format!("unexpected {}", describe(&t))),
            None => Err("the expression ends too early".into()),
        }
    }
}

fn describe(t: &Tok) -> String {
    match t {
        Tok::Num(n) => format!("number {n}"),
        Tok::Name(n) => format!("\"{n}\""),
        Tok::Op(o) => format!("\"{o}\""),
        Tok::LParen => "\"(\"".into(),
        Tok::RParen => "\")\"".into(),
        Tok::Comma => "\",\"".into(),
    }
}

/// Parses an expression.
pub fn parse(src: &str) -> Result<Expr, String> {
    let toks = tokenize(src)?;
    if toks.is_empty() {
        return Err("the expression is empty".into());
    }
    let mut p = Parser { toks, pos: 0 };
    let e = p.or()?;
    if let Some(t) = p.peek() {
        return Err(format!("unexpected {}", describe(t)));
    }
    Ok(e)
}

fn truth(b: bool) -> f64 {
    if b {
        1.0
    } else {
        0.0
    }
}

/// Values that differ only by rounding noise count as equal in comparisons.
fn close(a: f64, b: f64) -> bool {
    (a - b).abs() <= 1e-9 * a.abs().max(b.abs()).max(1.0)
}

fn call(name: &str, args: &[f64]) -> Result<f64, String> {
    let one = |f: fn(f64) -> f64| -> Result<f64, String> {
        match args {
            [x] => Ok(f(*x)),
            _ => Err(format!("{name}() takes one value")),
        }
    };
    match name {
        "sqrt" => one(f64::sqrt),
        "cbrt" => one(f64::cbrt),
        "abs" => one(f64::abs),
        "sin" => one(f64::sin),
        "cos" => one(f64::cos),
        "tan" => one(f64::tan),
        "asin" | "arcsin" => one(f64::asin),
        "acos" | "arccos" => one(f64::acos),
        "atan" | "arctan" => one(f64::atan),
        "sind" => one(|x| x.to_radians().sin()),
        "cosd" => one(|x| x.to_radians().cos()),
        "tand" => one(|x| x.to_radians().tan()),
        "ln" => one(f64::ln),
        "log10" => one(f64::log10),
        "log2" => one(f64::log2),
        "exp" => one(f64::exp),
        "floor" => one(f64::floor),
        "ceil" => one(f64::ceil),
        "sign" => one(f64::signum),
        "log" => match args {
            [x] => Ok(x.log10()),
            [x, b] => Ok(x.ln() / b.ln()),
            _ => Err("log() takes one or two values".into()),
        },
        "round" => match args {
            [x] => Ok(x.round()),
            [x, d] => {
                let f = 10f64.powi(*d as i32);
                Ok((x * f).round() / f)
            }
            _ => Err("round() takes one or two values".into()),
        },
        "min" if !args.is_empty() => Ok(args.iter().cloned().fold(f64::INFINITY, f64::min)),
        "max" if !args.is_empty() => Ok(args.iter().cloned().fold(f64::NEG_INFINITY, f64::max)),
        "gcd" | "lcm" => match args {
            [a, b] => {
                let (mut x, mut y) = (a.abs().round() as u64, b.abs().round() as u64);
                let (a0, b0) = (x, y);
                while y != 0 {
                    (x, y) = (y, x % y);
                }
                if name == "gcd" {
                    Ok(x as f64)
                } else {
                    Ok(a0.checked_div(x).map_or(0.0, |q| (q * b0) as f64))
                }
            }
            _ => Err(format!("{name}() takes two values")),
        },
        _ => Err(format!("unknown function {name}()")),
    }
}

impl Expr {
    /// Evaluates with the given variables.
    pub fn eval(&self, vars: &HashMap<String, f64>) -> Result<f64, String> {
        Ok(match self {
            Expr::Num(n) => *n,
            Expr::Var(name) => match vars.get(name) {
                Some(v) => *v,
                None => match name.as_str() {
                    "pi" => std::f64::consts::PI,
                    "e" => std::f64::consts::E,
                    _ => return Err(format!("unknown name \"{name}\"")),
                },
            },
            Expr::Neg(e) => -e.eval(vars)?,
            Expr::Not(e) => truth(e.eval(vars)? == 0.0),
            Expr::Bin(op, a, b) => {
                let x = a.eval(vars)?;
                // Short-circuit so `b != 0 and a / b > 1` is safe.
                if *op == "and" && x == 0.0 {
                    return Ok(0.0);
                }
                if *op == "or" && x != 0.0 {
                    return Ok(1.0);
                }
                let y = b.eval(vars)?;
                match *op {
                    "+" => x + y,
                    "-" => x - y,
                    "*" => x * y,
                    "/" => x / y,
                    "%" => x.rem_euclid(y),
                    "^" => x.powf(y),
                    "<" => truth(x < y && !close(x, y)),
                    "<=" => truth(x < y || close(x, y)),
                    ">" => truth(x > y && !close(x, y)),
                    ">=" => truth(x > y || close(x, y)),
                    "==" => truth(close(x, y)),
                    "!=" => truth(!close(x, y)),
                    "and" | "or" => truth(y != 0.0),
                    _ => unreachable!("unknown operator"),
                }
            }
            Expr::Call(name, args) => {
                let vals = args
                    .iter()
                    .map(|a| a.eval(vars))
                    .collect::<Result<Vec<_>, _>>()?;
                call(name, &vals)?
            }
        })
    }

    /// The variable names it uses, without constants.
    pub fn names(&self, out: &mut Vec<String>) {
        match self {
            Expr::Num(_) => {}
            Expr::Var(n) => {
                if n != "pi" && n != "e" && !out.contains(n) {
                    out.push(n.clone());
                }
            }
            Expr::Neg(e) | Expr::Not(e) => e.names(out),
            Expr::Bin(_, a, b) => {
                a.names(out);
                b.names(out);
            }
            Expr::Call(_, args) => args.iter().for_each(|a| a.names(out)),
        }
    }
}

/// Parses and evaluates in one step.
pub fn eval(src: &str, vars: &HashMap<String, f64>) -> Result<f64, String> {
    parse(src)?.eval(vars)
}

/// Reads a number the student typed, such as `0.75`, `3/4`, `sqrt(2)`, `2pi`
/// or `1,500` (a thousands comma). Units or words after the number are not
/// accepted.
pub fn read_answer(text: &str) -> Result<f64, String> {
    let t = text.trim().trim_end_matches('.');
    if t.is_empty() {
        return Err("no answer".into());
    }
    // A comma between digit groups is a thousands separator.
    let cleaned = strip_thousands(t);
    let v = eval(&cleaned, &HashMap::new())?;
    if v.is_finite() {
        Ok(v)
    } else {
        Err("that isn't a finite number".into())
    }
}

fn strip_thousands(t: &str) -> String {
    let chars: Vec<char> = t.chars().collect();
    let mut out = String::new();
    for (i, c) in chars.iter().enumerate() {
        if *c == ',' {
            let before = i > 0 && chars[i - 1].is_ascii_digit();
            let after3 = chars.len() >= i + 4
                && chars[i + 1..i + 4].iter().all(|d| d.is_ascii_digit())
                && chars.get(i + 4).is_none_or(|d| !d.is_ascii_digit());
            if before && after3 {
                continue;
            }
        }
        out.push(*c);
    }
    out
}

/// Shows a number the way a person would write it: whole numbers without a
/// decimal point, others with up to `decimals` places and no trailing zeros.
pub fn format_number(v: f64, decimals: u32) -> String {
    if !v.is_finite() {
        return v.to_string();
    }
    let f = 10f64.powi(decimals as i32);
    let r = (v * f).round() / f;
    let r = if r == 0.0 { 0.0 } else { r };
    if r.fract() == 0.0 && r.abs() < 1e15 {
        return format!("{}", r as i64);
    }
    let s = format!("{:.*}", decimals as usize, r);
    s.trim_end_matches('0').trim_end_matches('.').to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn v(pairs: &[(&str, f64)]) -> HashMap<String, f64> {
        pairs.iter().map(|(k, v)| (k.to_string(), *v)).collect()
    }

    #[test]
    fn arithmetic_and_precedence() {
        let none = HashMap::new();
        assert_eq!(eval("1 + 2 * 3", &none).unwrap(), 7.0);
        assert_eq!(eval("(1 + 2) * 3", &none).unwrap(), 9.0);
        assert_eq!(eval("2^3^2", &none).unwrap(), 512.0);
        assert_eq!(eval("-2^2", &none).unwrap(), -4.0);
        assert_eq!(eval("2^-1", &none).unwrap(), 0.5);
        assert_eq!(eval("7 % 3", &none).unwrap(), 1.0);
        assert_eq!(eval("2pi", &none).unwrap(), 2.0 * std::f64::consts::PI);
        assert_eq!(eval("3(1+1)", &none).unwrap(), 6.0);
        assert_eq!(eval("2.5e3", &none).unwrap(), 2500.0);
        assert_eq!(eval("2e", &none).unwrap(), 2.0 * std::f64::consts::E);
    }

    #[test]
    fn variables_functions_and_conditions() {
        let vars = v(&[("a", 3.0), ("b", 4.0), ("c", 1.0)]);
        assert_eq!(eval("sqrt(a^2 + b^2)", &vars).unwrap(), 5.0);
        assert_eq!(eval("b^2 - 4*a*c >= 0", &vars).unwrap(), 1.0);
        assert_eq!(eval("a > b or c == 1", &vars).unwrap(), 1.0);
        assert_eq!(eval("not (a < b)", &vars).unwrap(), 0.0);
        assert_eq!(eval("round(10/3, 2)", &vars).unwrap(), 3.33);
        assert_eq!(eval("gcd(12, 18) + lcm(4, 6)", &vars).unwrap(), 18.0);
        assert_eq!(eval("log(8, 2)", &vars).unwrap(), 3.0);
        assert!((eval("sind(30)", &vars).unwrap() - 0.5).abs() < 1e-12);
        assert_eq!(eval("0.1 + 0.2 == 0.3", &vars).unwrap(), 1.0);
        // Short-circuit keeps a division by zero out of the result.
        assert_eq!(eval("c == 0 and a / 0 > 1", &vars).unwrap(), 0.0);
        let mut names = Vec::new();
        parse("a*x + pi").unwrap().names(&mut names);
        assert_eq!(names, vec!["a", "x"]);
    }

    #[test]
    fn errors_are_readable() {
        let none = HashMap::new();
        assert!(eval("2 +", &none).unwrap_err().contains("ends too early"));
        assert!(eval("foo(2)", &none)
            .unwrap_err()
            .contains("unknown function"));
        assert!(eval("x + 1", &none).unwrap_err().contains("unknown name"));
        assert!(eval("(1 + 2", &none).unwrap_err().contains("missing"));
        assert!(eval("2 $ 3", &none).is_err());
    }

    #[test]
    fn student_answers() {
        assert_eq!(read_answer("3/4").unwrap(), 0.75);
        assert_eq!(read_answer(" 1,500 ").unwrap(), 1500.0);
        assert_eq!(read_answer("-2.5.").unwrap(), -2.5);
        assert!((read_answer("sqrt(2)").unwrap() - 2f64.sqrt()).abs() < 1e-12);
        assert!(read_answer("12 km").is_err());
        assert!(read_answer("").is_err());
        assert!(read_answer("1/0").is_err());
    }

    #[test]
    fn formatting() {
        assert_eq!(format_number(3.0, 2), "3");
        assert_eq!(format_number(1.23456, 2), "1.23");
        assert_eq!(format_number(2.5, 4), "2.5");
        assert_eq!(format_number(-0.0001, 2), "0");
        assert_eq!(format_number(1234567.0, 0), "1234567");
    }
}
