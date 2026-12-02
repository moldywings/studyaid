//! What a model costs, and the most a request could cost.
//!
//! Costs are kept in micro-dollars (millionths of a dollar) as whole numbers,
//! so totals never drift. A price of $X per million tokens is exactly X
//! micro-dollars per token, which keeps the arithmetic simple.

use serde::{Deserialize, Serialize};

/// Micro-dollars: 1_000_000 is one US dollar.
pub type Micros = u64;

pub const MICROS_PER_DOLLAR: f64 = 1_000_000.0;

pub fn dollars_to_micros(d: f64) -> Micros {
    if d.is_finite() && d > 0.0 {
        (d * MICROS_PER_DOLLAR).round() as Micros
    } else {
        0
    }
}

pub fn micros_to_dollars(m: Micros) -> f64 {
    m as f64 / MICROS_PER_DOLLAR
}

/// Dollars per million tokens.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Price {
    pub input: f64,
    pub output: f64,
    /// Some models charge more once the prompt passes a size; this is
    /// `(prompt tokens, input price, output price)` above that size.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub long_prompt: Option<(u64, f64, f64)>,
}

impl Price {
    pub const FREE: Price = Price {
        input: 0.0,
        output: 0.0,
        long_prompt: None,
    };

    pub const fn flat(input: f64, output: f64) -> Price {
        Price {
            input,
            output,
            long_prompt: None,
        }
    }

    pub fn rates(&self, input_tokens: u64) -> (f64, f64) {
        match self.long_prompt {
            Some((above, i, o)) if input_tokens > above => (i, o),
            _ => (self.input, self.output),
        }
    }

    /// What a request with these token counts costs, rounded up.
    pub fn cost(&self, input_tokens: u64, output_tokens: u64) -> Micros {
        let (i, o) = self.rates(input_tokens);
        (input_tokens as f64 * i + output_tokens as f64 * o).ceil() as Micros
    }

    pub fn is_valid(&self) -> bool {
        self.input.is_finite() && self.output.is_finite() && self.input >= 0.0 && self.output >= 0.0
    }
}

/// Built-in prices for Claude models (Anthropic's list prices, checked
/// 2026-11). Other providers' prices come from OpenRouter's model list or are
/// entered by the user from the provider's pricing page, because they change
/// too often to hard-code.
pub fn builtin_price(model: &str) -> Option<Price> {
    let p = match model {
        "claude-fable-5-2" => Price::flat(8.0, 40.0),
        "claude-fable-5-1" | "claude-fable-5" => Price::flat(10.0, 50.0),
        "claude-opus-5-5" => Price::flat(4.0, 20.0),
        "claude-opus-5" | "claude-opus-4-8" | "claude-opus-4-7" | "claude-opus-4-6" => {
            Price::flat(5.0, 25.0)
        }
        "claude-sonnet-5-5" | "claude-sonnet-5" => Price::flat(2.0, 10.0),
        "claude-sonnet-4-6" => Price::flat(3.0, 15.0),
        "claude-haiku-5-5" => Price {
            input: 0.10,
            output: 0.50,
            long_prompt: Some((100_000, 0.50, 2.50)),
        },
        "claude-haiku-4-5" => Price::flat(1.0, 5.0),
        _ => return None,
    };
    Some(p)
}

/// A deliberately high guess of how many tokens some text is, so the
/// spending check never underestimates. Real tokenizers average 3.5 to 4.5
/// bytes per token on English; this assumes 2.5, and adds room for the
/// message framing.
pub fn estimate_tokens(text: &str) -> u64 {
    (text.len() as u64 * 2).div_ceil(5) + 16
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dollars_per_million_is_micros_per_token() {
        let p = Price::flat(4.0, 20.0);
        // 1,000 input tokens at $4/M = $0.004 = 4,000 micros.
        assert_eq!(p.cost(1_000, 0), 4_000);
        assert_eq!(p.cost(0, 1_000), 20_000);
        assert_eq!(p.cost(1, 1), 24);
    }

    #[test]
    fn fractional_costs_round_up() {
        let p = Price::flat(0.10, 0.50);
        assert_eq!(p.cost(1, 0), 1); // 0.1 micros rounds up to 1
        assert_eq!(p.cost(10, 0), 1);
        assert_eq!(p.cost(11, 0), 2);
    }

    #[test]
    fn long_prompt_tier_applies_above_threshold() {
        let p = builtin_price("claude-haiku-5-5").unwrap();
        assert_eq!(p.cost(100_000, 0), 10_000);
        assert_eq!(p.cost(100_001, 0), 50_001);
    }

    #[test]
    fn estimate_is_on_the_high_side() {
        // 1,000 bytes of English is usually 220-290 tokens.
        let text = "word ".repeat(200);
        assert!(estimate_tokens(&text) >= 400);
        assert_eq!(estimate_tokens(""), 16);
    }

    #[test]
    fn dollar_conversion() {
        assert_eq!(dollars_to_micros(5.0), 5_000_000);
        assert_eq!(dollars_to_micros(-1.0), 0);
        assert_eq!(dollars_to_micros(f64::NAN), 0);
        assert!((micros_to_dollars(1_234_567) - 1.234567).abs() < 1e-9);
    }
}
