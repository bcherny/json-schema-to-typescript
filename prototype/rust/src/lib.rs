#![allow(clippy::too_many_arguments, clippy::type_complexity)]
pub mod ast;
pub mod core;
pub mod ctx;
pub mod generator;
pub mod items;
pub mod json;
pub mod keys;
pub mod layout;
pub mod names;
pub mod normalizer;
pub mod optimizer;
pub mod parser;
pub mod references;
pub mod resolver;
pub mod said;
pub mod text;

pub use crate::ctx::{compile, Opts};
