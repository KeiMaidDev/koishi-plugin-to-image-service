import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import EventEmitter from "node:events";

import {
  BeanHelper,
  Files,
  Objects,
} from "koishi-plugin-rzgtboeyndxsklmq-commons";

import FontKit from "fontkit";

import type { Config } from "./config";

export namespace FontManagement {
  export type FontWeight = 100 | 200 | 300 | 400 | 500 | 600 | 700 | 800 | 900;
  export type FontFormat = "ttf" | "otf" | "woff" | "woff2";
  export type ColrVer = 0 | 1;
  export interface FontFile {
    filePath: string;
    format: FontFormat;
    data: Buffer;
  }
  export interface Font {
    family: string;
    name: string;
    weight: FontWeight;
    italic: boolean;
    variable: boolean;
    colrVer?: FontManagement.ColrVer;
    emoji: boolean;
    characterCount: number;
    ligatureCount: number;
    filePath: string;
    format: FontFormat;
    data: Buffer;
    dataSize: number;
    hash: string;
  }
  export interface Family {
    family: string;
    totalDataSize: number;
    members: Font[];
  }

  export interface EmitterEventMap {
    fontChange: [
      {
        type: "add" | "remove";
        familyNames: string[];
        allFamilyNames: string[];
      },
    ];
  }
}

class FontManagementEventEmitter extends EventEmitter<FontManagement.EmitterEventMap> {}

export class FontManagement extends BeanHelper.BeanType<Config> {
  readonly FontExt: FontManagement.FontFormat[] = [
    "ttf",
    "otf",
    "woff",
    "woff2",
  ];
  readonly defaultFontDir = path.resolve(__dirname, "../assets/font");
  defaultFonts: FontManagement.Font[];
  readonly defaultEmojiFontFile = path.resolve(
    __dirname,
    "../assets/TwemojiCOLRv0.ttf",
  );
  defaultEmojiFont: FontManagement.Font;

  eventEmitter = new FontManagementEventEmitter();
  fontPool: Record<string, FontManagement.Font> = {};

  async start() {
    await this._loadFontDir([this.defaultFontDir], true);
    this.defaultEmojiFont = this.parseFont(
      await this.parseFontFile(this.defaultEmojiFontFile),
    );

    await this.loadConfig();
  }

  async loadConfig() {
    const config = this.config.font;
    if (Objects.isNotNull(config?.dir)) {
      const dir = path.isAbsolute(config.dir)
        ? config.dir
        : path.resolve(this.ctx.baseDir, config.dir);
      await this.loadFontDir([dir]);
    }
  }

  ext(filePath: string) {
    return path.extname(filePath)?.toLowerCase().replace(/^\./g, "");
  }

  private async parseFontFile(
    filePath: string,
  ): Promise<FontManagement.FontFile> {
    const ext = this.ext(filePath);
    if (!this.FontExt.includes(ext as any)) {
      return null;
    }

    return {
      filePath,
      format: ext as any,
      data: await fs.readFile(filePath),
    };
  }

  private validateFontBuffer(data: Buffer): string | null {
    if (!Buffer.isBuffer(data) || data.length < 12) {
      return "font file too short";
    }
    const sig = data.readUInt32BE(0);
    if (sig === 0x774f4646 || sig === 0x774f4632) {
      return null;
    }
    if (
      sig !== 0x00010000 &&
      sig !== 0x4f54544f &&
      sig !== 0x74727565 &&
      sig !== 0x74797031
    ) {
      return null;
    }
    const numTables = data.readUInt16BE(4);
    if (numTables === 0 || numTables > 256 || 12 + numTables * 16 > data.length) {
      return `invalid SFNT table count (${numTables})`;
    }
    for (let i = 0; i < numTables; i++) {
      const pos = 12 + i * 16;
      const tag = data.toString("ascii", pos, pos + 4);
      const offset = data.readUInt32BE(pos + 8);
      const length = data.readUInt32BE(pos + 12);
      if (offset + length > data.length) {
        return `SFNT table ${tag.trim()} truncated (${offset + length} > ${data.length})`;
      }
      if (tag === "GSUB" && length > 0) {
        if (length < 10) {
          return `GSUB table too short (${length})`;
        }
        const major = data.readUInt16BE(offset);
        const minor = data.readUInt16BE(offset + 2);
        if (major !== 1 || minor > 1) {
          return `invalid GSUB version ${major}.${minor}`;
        }
        for (const rel of [
          data.readUInt16BE(offset + 4),
          data.readUInt16BE(offset + 6),
          data.readUInt16BE(offset + 8),
        ]) {
          if (
            rel > 0 &&
            (rel + 2 > length ||
              rel + 2 + data.readUInt16BE(offset + rel) * 2 > length)
          ) {
            return "corrupted GSUB header offset or count";
          }
        }
      }
      if (tag === "cmap" && length > 0) {
        if (length < 4) {
          return `cmap table too short (${length})`;
        }
        const numSubtables = data.readUInt16BE(offset + 2);
        if (4 + numSubtables * 8 > length) {
          return "corrupted cmap subtable directory";
        }
      }
    }
    return null;
  }

  parseFont(fontFile: FontManagement.FontFile): FontManagement.Font {
    if (!fontFile?.data) {
      return null;
    }
    const invalidReason = this.validateFontBuffer(fontFile.data);
    if (invalidReason) {
      this.ctx.logger.warn(
        `skip corrupted font file ${fontFile.filePath}: ${invalidReason}`,
      );
      return null;
    }
    try {
      const font = FontKit.create(fontFile.data);
      if (font.type !== "TTF" && font.type !== "WOFF" && font.type !== "WOFF2") {
        return null;
      }
      let ligatureCount = 0;
      const lookupList = font["GSUB"]?.lookupList;
      const lookupLen = lookupList?.length || 0;
      for (let i = 0; i < lookupLen; i++) {
        const lookup = lookupList.get(i);
        if (lookup?.lookupType !== 4 && lookup?.lookupType !== 7) {
          continue;
        }
        lookup?.subTables?.forEach((subtable: any) => {
          const target = subtable?.extension || subtable;
          if (target?.coverage && target?.ligatureSets) {
            ligatureCount += target.ligatureSets
              .toArray()
              .reduce((acc: number, set: any) => acc + set.length, 0);
          }
        });
      }
      const family =
        font.getName("preferredFamily", "") || font.getName("fontFamily", "");
      return {
        family,
        name: font.fullName,
        weight: (font["OS/2"]?.usWeightClass || 400) as any,
        italic: font["OS/2"]?.fsSelection?.italic || font.italicAngle !== 0,
        variable:
          font.variationAxes && Object.keys(font.variationAxes).length > 0,
        ...("COLR" in font
          ? {
              colrVer: (font["COLR"]?.["version"] as FontManagement.ColrVer) || 0,
            }
          : {}),
        emoji:
          family.toLowerCase().includes("emoji") ||
          font.fullName.toLowerCase().includes("emoji"),
        characterCount: font.characterSet.length,
        ligatureCount,
        filePath: fontFile.filePath,
        format: fontFile.format,
        data: fontFile.data,
        dataSize: fontFile.data.length,
        hash: crypto.createHash("sha256").update(fontFile.data).digest("hex"),
      };
    } catch (e) {
      this.ctx.logger.warn(
        `skip invalid font file ${fontFile.filePath}: ${e instanceof Error ? e.message : e}`,
      );
      return null;
    }
  }

  fontSort(a: FontManagement.Font, b: FontManagement.Font) {
    if (a.family !== b.family) {
      return a.family.localeCompare(b.family);
    }
    if (a.variable !== b.variable) {
      return (b.variable ? 1 : 0) - (a.variable ? 1 : 0);
    }
    if (a.weight !== b.weight) {
      return a.weight - b.weight;
    }
    if (a.italic !== b.italic) {
      return (a.italic ? 1 : 0) - (b.italic ? 1 : 0);
    }
  }

  async loadFontDir(dirPaths: string[]) {
    return this._loadFontDir(dirPaths, false);
  }
  private async _loadFontDir(dirPaths: string[], isDefault: boolean) {
    const filePaths = [];
    for (const dirPath of dirPaths) {
      try {
        const files = await Files.readDirFiles(dirPath);
        filePaths.push(...files);
      } catch (e) {
        this.ctx.logger.error(e);
      }
    }
    return this._loadFontFiles(filePaths, isDefault);
  }

  async loadFontFiles(filePaths: string[]) {
    return this._loadFontFiles(filePaths, false);
  }
  private async _loadFontFiles(filePaths: string[], isDefault: boolean) {
    const fontFiles: FontManagement.FontFile[] = [];
    for (const filePath of filePaths) {
      const fontFile = await this.parseFontFile(filePath);
      if (fontFile) {
        fontFiles.push(fontFile);
      }
    }
    return this._loadFont(fontFiles, isDefault);
  }

  loadFont(fontFiles: FontManagement.FontFile[]) {
    return this._loadFont(fontFiles, false);
  }
  private _loadFont(fontFiles: FontManagement.FontFile[], isDefault: boolean) {
    const fonts: FontManagement.Font[] = [];
    for (const fontFile of fontFiles) {
      const font = this.parseFont(fontFile);
      if (font) {
        fonts.push(font);
      }
    }

    fonts.sort(this.fontSort);

    if (isDefault) {
      this.defaultFonts = fonts;
    } else {
      for (const font of fonts) {
        this.fontPool[font.hash] = font;
      }
      this.eventEmitter.emit("fontChange", {
        type: "add",
        familyNames: this.getFamilyNames(fonts),
        allFamilyNames: this.getFamilyNames(),
      });
      this.fontChangeLog(fonts, "load");
    }

    return fonts;
  }

  removeFont(fonts: FontManagement.Font[]) {
    for (const font of fonts) {
      delete this.fontPool[font.hash];
    }
    this.eventEmitter.emit("fontChange", {
      type: "remove",
      familyNames: this.getFamilyNames(fonts),
      allFamilyNames: this.getFamilyNames(),
    });
    this.fontChangeLog(fonts, "remove");
  }

  private fontChangeLog(fonts: FontManagement.Font[], msg: string) {
    if (this.config?.logInfo) {
      this.ctx.logger.info(
        `${msg} font: ${this.getFamilyNames(fonts).join(", ")}`,
      );
      this.ctx.logger.info(
        `current fonts: ${this.getFamilyNames().join(", ")}`,
      );
    }
  }

  getFamilyNames(
    fonts: FontManagement.Font[] | Record<string, FontManagement.Font> = this
      .fontPool,
  ) {
    const familyNames: string[] = [];
    Object.values(fonts).forEach((font) => {
      if (!familyNames.includes(font.family)) {
        familyNames.push(font.family);
      }
    });
    return familyNames;
  }

  getAllFamily(simple: boolean = false) {
    const fonts: FontManagement.Font[] = [];
    for (const hash in this.fontPool) {
      fonts.push(this.fontPool[hash]);
    }
    fonts.sort(this.fontSort);

    const familiesMap: Record<string, FontManagement.Family> = {};
    const families: FontManagement.Family[] = [];
    for (const font of fonts) {
      if (!familiesMap[font.family]) {
        const family: FontManagement.Family = {
          family: font.family,
          totalDataSize: 0,
          members: [],
        };
        familiesMap[font.family] = family;
        families.push(family);
      }
      const family = familiesMap[font.family];
      family.totalDataSize += font.dataSize;
      if (simple) {
        const f = { ...font };
        delete f.data;
        family.members.push(f);
      } else {
        family.members.push(font);
      }
    }
    return families;
  }

  private emojiRegex = new RegExp(
    "" +
      "\\p{Emoji_Presentation}|\\p{Extended_Pictographic}|[^\x00-\x7F](?<=\\p{Emoji_Component})",
    "u",
  );
  isEmoji(t: string) {
    return this.emojiRegex.test(t);
  }

  getFonts({
    formats,
    needVariable,
    needColr,
    preferredFamilyNames,
    applyConfig = true,
    needFallback = true,
    allowFallbackEmoji,
    fallbackSort = "familySize",
    fallbackSizeMax = 1,
    needDefaultFonts = true,
    allowOnlyEmoji,
    needDefaultEmojiFont,
  }: {
    formats: FontManagement.FontFormat[];
    needVariable?: true;
    needColr?: true | FontManagement.ColrVer[];
    preferredFamilyNames?: string[];
    applyConfig?: boolean;
    needFallback?: boolean;
    allowFallbackEmoji?: true;
    fallbackSort?: "familySize";
    fallbackSizeMax?: number;
    needDefaultFonts?: boolean;
    allowOnlyEmoji?: true;
    needDefaultEmojiFont?: true;
  }) {
    const fonts: FontManagement.Font[] = [];
    for (const hash in this.fontPool) {
      const font = this.fontPool[hash];
      if (
        formats.includes(font.format) &&
        (!font.variable || needVariable) &&
        (!("colrVer" in font) ||
          needColr === true ||
          needColr?.includes(font.colrVer))
      ) {
        fonts.push(font);
      }
    }

    const resFonts: FontManagement.Font[] = [];
    const pickFamilyFont = (familyNames: String[]) => {
      familyNames?.forEach((familyName) => {
        fonts.forEach((font) => {
          if (font.family === familyName) {
            resFonts.push(font);
          }
        });
      });
    };

    const res = (res = resFonts) => {
      const ec = res.reduce((pv, font) => (font.emoji ? pv + 1 : pv), 0);
      if (!allowOnlyEmoji && ec >= res.length) {
        res = [...this.defaultFonts, ...res];
      }
      if (needDefaultEmojiFont && needColr && ec <= 0) {
        res = [...res, this.defaultEmojiFont];
      }
      return res;
    };

    pickFamilyFont(preferredFamilyNames);

    if (applyConfig && resFonts.length < 1) {
      pickFamilyFont(this.config?.font?.defaultFamily);
    }

    if (resFonts.length > 0) {
      return res();
    }

    if (needFallback) {
      let fallbackFonts = fonts;
      if (!allowFallbackEmoji) {
        fallbackFonts = fallbackFonts.filter((f) => !f.emoji);
      }
      const familyNames = this.getFamilyNames(fallbackFonts);

      if (fallbackSort === "familySize" && fallbackFonts.length > 1) {
        const familySize: Record<string, number> = {};
        for (const font of fallbackFonts) {
          familySize[font.family] ||= 0;
          familySize[font.family] += font.dataSize;
        }
        familyNames.sort((a, b) => familySize[b] - familySize[a]);
      }

      if (fallbackSizeMax > 0 && familyNames.length > fallbackSizeMax) {
        familyNames.length = fallbackSizeMax;
      }
      pickFamilyFont(familyNames);
    }

    if (needDefaultFonts && resFonts.length < 1) {
      return res(this.defaultFonts);
    }
    return res();
  }
}
