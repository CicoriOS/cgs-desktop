use iced::Font;
use serde::Deserialize;
use std::{env, fs, path::PathBuf};

#[derive(Clone, Copy)]
pub enum Lang {
    Zh,
    En,
}

impl Lang {
    pub fn detect() -> Self {
        let configured = home().and_then(|home| {
            let base = home.join(".cgs");
            ["desktop/settings.json", "desktop-settings.json", "desktop.json"]
                .iter()
                .find_map(|rel| {
                    let cfg: DesktopConfig =
                        serde_json::from_slice(&fs::read(base.join(rel)).ok()?).ok()?;
                    cfg.lang.or(cfg.language).filter(|s| !s.trim().is_empty())
                })
        });
        let language = configured.or_else(sys_locale::get_locale);
        if language.is_some_and(|s| s.trim().to_ascii_lowercase().starts_with("zh")) {
            Self::Zh
        } else {
            Self::En
        }
    }

    pub fn pick<'a>(self, zh: &'a str, en: &'a str) -> &'a str {
        match self {
            Self::Zh => zh,
            Self::En => en,
        }
    }

    pub fn font(self) -> Font {
        if !matches!(self, Self::Zh) {
            return Font::DEFAULT;
        }
        // Iced's software renderer also loads the system fonts, but the Basic shaper
        // won't use their CJK faces when its default face is a Latin-only sans serif.
        let mut db = fontdb::Database::new();
        db.load_system_fonts();
        const CJK: &[&str] = &[
            "PingFang SC",
            "Microsoft YaHei",
            "Microsoft YaHei UI",
            "Noto Sans CJK SC",
            "Noto Sans SC",
            "Source Han Sans SC",
            "WenQuanYi Zen Hei",
            "WenQuanYi Micro Hei",
            "Heiti SC",
            "SimHei",
            "SimSun",
            "Noto Sans CJK TC",
            "Noto Serif CJK SC",
            "Droid Sans Fallback",
            "Arial Unicode MS",
        ];
        let known = CJK.iter()
            .copied()
            .find(|&family| db.faces().any(|face| face.families.iter().any(|(name, _)| name == family)));
        if let Some(family) = known {
            return Font::with_name(family);
        }
        // Local or distribution-specific families may not use the standard names.
        for face in db.faces() {
            let Some((family, _)) = face.families.first() else { continue };
            let supported = db.with_face_data(face.id, |bytes, index| {
                ttf_parser::Face::parse(bytes, index).is_ok_and(|font| {
                    "CGS检测到核心服务崩溃取消并重启上传"
                        .chars().all(|ch| font.glyph_index(ch).is_some())
                })
            });
            if supported == Some(true) {
                // Iced names fonts with a static string; only one family is chosen per process.
                return Font::with_name(family.clone().leak());
            }
        }
        Font::DEFAULT
    }
}

pub fn home() -> Option<PathBuf> {
    env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(PathBuf::from)
}

#[derive(Deserialize)]
struct DesktopConfig {
    lang: Option<String>,
    language: Option<String>,
}
