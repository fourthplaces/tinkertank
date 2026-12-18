//! Zero-dependency `.machine` compiler library: lexer, parser, static checker,
//! closed-world TypeScript purity guard, Samek Linear Statechart viewer,
//! and TypeScript / Rust code emitters.

pub mod ast;
pub mod checker;
pub mod diff;
pub mod emit;
pub mod inspect;
pub mod lexer;
pub mod parser;
pub mod sha256;
pub mod ts_guard;
pub mod view;
