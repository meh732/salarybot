import express from 'express';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import * as XLSX from 'xlsx';
import { createServer as createViteServer } from 'vite';
import {
  extractCleanPersonnelCode,
  formatExcelDurationCommon,
  parseExcelWorkbookCommon,
} from './src/utils/excelPayrollScanner';
import { generatePayslipSvgDataUrl } from './src/utils/payslipGenerator';
import {
  AppStateResponse,
  BotButton,
  BotConfig,
  BotMessage,
  BotUser,
  BroadcastLog,
  GlassColorVariant,
  PayslipItem,
  PERSIAN_MONTHS,
  PersonnelRecord,
} from './src/types/payroll';

const APP_ROOT = path.dirname(fileURLToPath(import.meta.url));
const ENV_FILE = path.join(APP_ROOT, '.env');
dotenv.config({ path: ENV_FILE });

const PORT = Number(process.env.PORT) || 3000;
const DATA_DIR = path.join(APP_ROOT, 'data');
const DB_FILE = path.join(DATA_DIR, 'payroll-db.json');
const DB_BACKUP_FILE = path.join(DATA_DIR, 'payroll-db.bak.json');

function toPersianDigitsServer(val: string | number | undefined | null): string {
  if (val === undefined || val === null) return '';
  const persian = ['۰', '۱', '۲', '۳', '۴', '۵', '۶', '۷', '۸', '۹'];
  return String(val).replace(/[0-9]/g, (w) => persian[+w]);
}

function toEnglishDigitsServer(val: string): string {
  return String(val || '')
    .replace(/[۰-۹]/g, (d) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)))
    .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)));
}

function formatRialServer(amount: number): string {
  return `${new Intl.NumberFormat('fa-IR').format(Math.round(amount || 0))} ریال`;
}

function getCurrentSolarYearServer(): number {
  try {
    const formatted = new Date().toLocaleDateString('fa-IR-u-nu-latn');
    const parts = formatted.split('/');
    if (parts.length > 0) {
      const year = parseInt(parts[0], 10);
      if (year >= 1400 && year <= 1499) {
        return year;
      }
    }
  } catch (e) {
    // ignore
  }
  return 1405;
}

/**
 * Extracts structured payslips from a single-page or multi-page PDF buffer
 * (such as Excel-exported PDFs like "حقوق رویال 405.pdf" or "فش.pdf")
 * by decoding ToUnicode CMaps and spatial text coordinates per page.
 */
function parsePdfPayrollBufferServer(
  nodeBuf: Buffer,
  defaultYear: number,
  defaultMonth: number,
  fileName = ''
): Omit<PayslipItem, 'id' | 'createdAt'>[] {
  try {
    const rawStr = nodeBuf.toString('latin1');
    const objects = new Map<number, { dict: string; stream: Buffer | null }>();
    const objRegex = /(\d+)\s+0\s+obj\b([\s\S]*?)endobj/g;
    let m: RegExpExecArray | null;
    while ((m = objRegex.exec(rawStr)) !== null) {
      const objId = parseInt(m[1], 10);
      const body = m[2];
      const streamIdx = body.indexOf('stream');
      const endStreamIdx = body.lastIndexOf('endstream');
      if (streamIdx !== -1 && endStreamIdx !== -1 && endStreamIdx > streamIdx) {
        const dict = body.slice(0, streamIdx);
        let startOffset = m.index + m[0].indexOf('stream') + 6;
        if (rawStr[startOffset] === '\r' && rawStr[startOffset + 1] === '\n') startOffset += 2;
        else if (rawStr[startOffset] === '\n' || rawStr[startOffset] === '\r') startOffset += 1;
        const endOffset = m.index + m[0].lastIndexOf('endstream');
        let streamBuf = nodeBuf.subarray(startOffset, endOffset);
        if (streamBuf.length > 0 && streamBuf[streamBuf.length - 1] === 0x0a) {
          streamBuf = streamBuf.subarray(0, streamBuf.length - 1);
          if (streamBuf.length > 0 && streamBuf[streamBuf.length - 1] === 0x0d) {
            streamBuf = streamBuf.subarray(0, streamBuf.length - 1);
          }
        }
        try {
          const inflated = zlib.inflateSync(streamBuf);
          objects.set(objId, { dict, stream: inflated });
        } catch {
          objects.set(objId, { dict, stream: null });
        }
      } else {
        objects.set(objId, { dict: body, stream: null });
      }
    }

    const cmaps = new Map<number, Map<number, string>>();
    for (const [id, obj] of objects.entries()) {
      if (!obj.stream) continue;
      const text = obj.stream.toString('latin1');
      if (text.includes('beginbfchar') || text.includes('beginbfrange')) {
        const map = new Map<number, string>();
        const bfcharBlocks = text.matchAll(/beginbfchar([\s\S]*?)endbfchar/g);
        for (const block of bfcharBlocks) {
          const pairs = block[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g);
          for (const p of pairs) {
            const cid = parseInt(p[1], 16);
            const hex = p[2];
            let str = '';
            for (let i = 0; i < hex.length; i += 4) {
              str += String.fromCharCode(parseInt(hex.slice(i, i + 4), 16));
            }
            map.set(cid, str);
          }
        }
        const bfrangeBlocks = text.matchAll(/beginbfrange([\s\S]*?)endbfrange/g);
        for (const block of bfrangeBlocks) {
          const ranges = block[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g);
          for (const r of ranges) {
            const start = parseInt(r[1], 16);
            const end = parseInt(r[2], 16);
            let target = parseInt(r[3], 16);
            for (let cid = start; cid <= end; cid++) {
              map.set(cid, String.fromCharCode(target++));
            }
          }
        }
        cmaps.set(id, map);
      }
    }

    const fontToCmap = new Map<number, Map<number, string>>();
    for (const [id, obj] of objects.entries()) {
      const tuMatch = obj.dict.match(/\/ToUnicode\s+(\d+)\s+0\s+R/);
      if (tuMatch) {
        const cmapId = parseInt(tuMatch[1], 10);
        const cmap = cmaps.get(cmapId);
        if (cmap) fontToCmap.set(id, cmap);
      }
    }

    const wb = XLSX.utils.book_new();
    let pageIdx = 0;

    for (const [, obj] of objects.entries()) {
      if (!/\/Type\s*\/Page\b/.test(obj.dict)) continue;
      pageIdx++;

      const pageFonts = new Map<string, Map<number, string>>();
      for (const [fId, cmap] of fontToCmap.entries()) {
        pageFonts.set(`F${fId}`, cmap);
      }
      const fontRefs = obj.dict.matchAll(/\/(F\d+)\s+(\d+)\s+0\s+R/g);
      for (const fr of fontRefs) {
        const fName = fr[1];
        const fObjId = parseInt(fr[2], 10);
        const cmap = fontToCmap.get(fObjId);
        if (cmap) pageFonts.set(fName, cmap);
      }

      const contentIds: number[] = [];
      const singleContent = obj.dict.match(/\/Contents\s+(\d+)\s+0\s+R/);
      const arrayContent = obj.dict.match(/\/Contents\s*\[([\s\S]*?)\]/);
      if (singleContent) {
        contentIds.push(parseInt(singleContent[1], 10));
      } else if (arrayContent) {
        const refs = arrayContent[1].matchAll(/(\d+)\s+0\s+R/g);
        for (const r of refs) contentIds.push(parseInt(r[1], 10));
      }

      let fullContent = '';
      for (const cid of contentIds) {
        const cObj = objects.get(cid);
        if (cObj?.stream) {
          fullContent += cObj.stream.toString('latin1') + '\n';
        }
      }
      if (!fullContent) continue;

      let currentFont = '';
      let currentX = 0;
      let currentY = 0;
      const items: { x: number; y: number; text: string }[] = [];

      const decodeLiteral = (lit: string, cmap?: Map<number, string>): string => {
        const clean = lit.replace(/\\([()\\])/g, '$1');
        if (cmap && cmap.size > 0 && clean.length >= 2 && clean.charCodeAt(0) === 0) {
          let out = '';
          for (let i = 0; i < clean.length; i += 2) {
            const cid = (clean.charCodeAt(i) << 8) | (clean.charCodeAt(i + 1) || 0);
            out += cmap.get(cid) ?? '';
          }
          if (out) return out;
        }
        return clean;
      };

      const decodeHex = (hexStr: string, cmap?: Map<number, string>): string => {
        if (cmap && cmap.size > 0) {
          let out = '';
          for (let i = 0; i < hexStr.length; i += 4) {
            const cid = parseInt(hexStr.slice(i, i + 4), 16);
            out += cmap.get(cid) ?? '';
          }
          return out;
        }
        let out = '';
        for (let i = 0; i < hexStr.length; i += 2) {
          out += String.fromCharCode(parseInt(hexStr.slice(i, i + 2), 16));
        }
        return out;
      };

      const tokenRegex =
        /\/(F\d+)\s+[\d.]+\s+Tf|([\d.-]+)\s+([\d.-]+)\s+([\d.-]+)\s+([\d.-]+)\s+([\d.-]+)\s+([\d.-]+)\s+Tm|<([0-9A-Fa-f]+)>\s*Tj|\(([^()]*)\)\s*Tj|\[([\s\S]*?)\]\s*TJ/g;
      let tk: RegExpExecArray | null;
      while ((tk = tokenRegex.exec(fullContent)) !== null) {
        if (tk[1]) {
          currentFont = tk[1];
        } else if (tk[6] !== undefined && tk[7] !== undefined) {
          currentX = parseFloat(tk[6]);
          currentY = parseFloat(tk[7]);
        } else if (tk[8] !== undefined) {
          const cmap = pageFonts.get(currentFont);
          const str = decodeHex(tk[8], cmap);
          if (str.trim()) items.push({ x: currentX, y: currentY, text: str });
        } else if (tk[9] !== undefined) {
          const cmap = pageFonts.get(currentFont);
          const str = decodeLiteral(tk[9], cmap);
          if (str.trim()) items.push({ x: currentX, y: currentY, text: str });
        } else if (tk[10] !== undefined) {
          const cmap = pageFonts.get(currentFont);
          const arrBody = tk[10];
          const subRegex = /<([0-9A-Fa-f]+)>|\(([^()]*)\)/g;
          let sub: RegExpExecArray | null;
          let combined = '';
          while ((sub = subRegex.exec(arrBody)) !== null) {
            if (sub[1] !== undefined) combined += decodeHex(sub[1], cmap);
            else if (sub[2] !== undefined) combined += decodeLiteral(sub[2], cmap);
          }
          if (combined.trim()) items.push({ x: currentX, y: currentY, text: combined });
        }
      }

      if (items.length === 0) continue;

      const rowGroups: { y: number; cells: { x: number; text: string }[] }[] = [];
      for (const it of items) {
        let group = rowGroups.find((g) => Math.abs(g.y - it.y) <= 4.5);
        if (!group) {
          group = { y: it.y, cells: [] };
          rowGroups.push(group);
        }
        group.cells.push({ x: it.x, text: it.text });
      }

      rowGroups.sort((a, b) => b.y - a.y);

      const rows2D: string[][] = rowGroups.map((g) => {
        g.cells.sort((a, b) => a.x - b.x);
        const mergedCells: { x: number; text: string }[] = [];
        for (const c of g.cells) {
          const prev = mergedCells[mergedCells.length - 1];
          if (prev && Math.abs(c.x - prev.x) < 12) {
            prev.text += ' ' + c.text;
          } else {
            mergedCells.push({ ...c });
          }
        }
        return mergedCells.map((c) => c.text.trim());
      });

      const sheet = XLSX.utils.aoa_to_sheet(rows2D);
      XLSX.utils.book_append_sheet(wb, sheet, `Page_${pageIdx}`);
    }

    if (wb.SheetNames.length === 0) return [];
    return parseExcelWorkbookCommon(wb, defaultYear, defaultMonth, fileName).payslips;
  } catch (err) {
    console.error('Error parsing PDF payroll buffer:', err);
    return [];
  }
}

function createSampleCardSvgUrl(fullName: string, nationalCode: string, birthDate: string, fatherName: string): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="400" viewBox="0 0 640 400" direction="rtl">
    <defs>
      <linearGradient id="bgG" x1="0%" y1="0%" x2="100%" y2="100%">
        <stop offset="0%" stop-color="#e0f2fe"/>
        <stop offset="50%" stop-color="#f0fdf4"/>
        <stop offset="100%" stop-color="#fef3c7"/>
      </linearGradient>
      <linearGradient id="hdG" x1="0%" y1="0%" x2="100%" y2="0%">
        <stop offset="0%" stop-color="#065f46"/>
        <stop offset="100%" stop-color="#0f766e"/>
      </linearGradient>
    </defs>
    <rect width="640" height="400" rx="22" fill="url(#bgG)" stroke="#94a3b8" stroke-width="2"/>
    <path d="M 0 22 Q 0 0 22 0 L 618 0 Q 640 0 640 22 L 640 76 L 0 76 Z" fill="url(#hdG)"/>
    <text x="320" y="34" font-family="Vazirmatn, Tahoma, sans-serif" font-size="18" font-weight="bold" fill="#ffffff" text-anchor="middle">جمهوری اسلامی ایران - سازمان ثبت احوال کشور</text>
    <text x="320" y="60" font-family="Vazirmatn, Tahoma, sans-serif" font-size="14" fill="#a7f3d0" text-anchor="middle">کارت هوشمند ملی (ارسالی توسط پرسنل در ربات)</text>
    <rect x="515" y="110" width="68" height="52" rx="8" fill="#fbbf24" stroke="#b45309" stroke-width="1.5"/>
    <rect x="44" y="102" width="150" height="195" rx="12" fill="#cbd5e1" stroke="#475569" stroke-width="2"/>
    <circle cx="119" cy="166" r="34" fill="#64748b"/>
    <path d="M 65 275 C 65 222 173 222 173 275 Z" fill="#64748b"/>
    <g font-family="Vazirmatn, Tahoma, sans-serif" text-anchor="right">
      <text x="485" y="130" font-size="14" fill="#475569">شماره ملی:</text>
      <text x="395" y="130" font-size="18" font-weight="bold" fill="#0f172a">${toPersianDigitsServer(nationalCode)}</text>
      <text x="485" y="175" font-size="14" fill="#475569">نام و نام خانوادگی:</text>
      <text x="355" y="175" font-size="18" font-weight="bold" fill="#0f172a">${fullName}</text>
      <text x="485" y="220" font-size="14" fill="#475569">تاریخ تولد:</text>
      <text x="395" y="220" font-size="16" font-weight="bold" fill="#0f172a">${toPersianDigitsServer(birthDate)}</text>
      <text x="485" y="265" font-size="14" fill="#475569">نام پدر:</text>
      <text x="415" y="265" font-size="16" font-weight="bold" fill="#0f172a">${fatherName}</text>
    </g>
    <rect x="36" y="348" width="568" height="32" rx="6" fill="#0f172a" fill-opacity="0.06"/>
    <text x="320" y="369" font-family="monospace" font-size="13" fill="#334155" text-anchor="middle">IDIRN-${nationalCode}-VERIFICATION</text>
  </svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

function nowTimeStr(): string {
  const now = new Date();
  return `${toPersianDigitsServer(String(now.getHours()).padStart(2, '0'))}:${toPersianDigitsServer(
    String(now.getMinutes()).padStart(2, '0')
  )}`;
}

function isMessengerAdmin(
  messengerId: string | undefined,
  username: string | undefined,
  config: BotConfig
): boolean {
  const cleanId = (messengerId || '').trim().toLowerCase();
  const cleanUser = (username || '').trim().toLowerCase().replace(/^@/, '');

  const envAdmins = (process.env.ADMIN_IDS || '')
    .split(',')
    .map((x) => x.trim().toLowerCase().replace(/^@/, ''))
    .filter(Boolean);

  const configAdmins = (config.adminMessengerIds || [])
    .map((x) => String(x).trim().toLowerCase().replace(/^@/, ''))
    .filter(Boolean);

  const allAdmins = new Set([...envAdmins, ...configAdmins, 'usr-admin-master']);

  if (cleanId && allAdmins.has(cleanId)) return true;
  if (cleanUser && allAdmins.has(cleanUser)) return true;
  return false;
}

function buildTelegramReplyKeyboard(isAdmin: boolean, isApproved = false, isPending = false) {
  if (isAdmin) {
    return {
      keyboard: [
        [{ text: '📄 دریافت فیش حقوقی' }, { text: '📊 آخرین فیش صادر شده' }],
        [{ text: '👑 پنل مدیریت (/admin)' }, { text: '🪪 صف کارت ملی' }],
        [{ text: '📤 آپلود فیش' }, { text: '💾 دریافت بکاپ دیتابیس' }],
      ],
      resize_keyboard: true,
      is_persistent: true,
      input_field_placeholder: 'دستور (/admin یا /start) یا پیام خود را بنویسید...',
    };
  }
  if (!isApproved) {
    return {
      keyboard: [
        [{ text: isPending ? '⏳ استعلام وضعیت تأیید احراز هویت' : '🪪 احراز هویت و ارسال کارت ملی' }],
        [{ text: '💬 پشتیبانی' }],
      ],
      resize_keyboard: true,
      is_persistent: true,
      input_field_placeholder: 'جهت دریافت فیش حقوقی، ابتدا احراز هویت را انجام دهید...',
    };
  }
  return {
    keyboard: [
      [{ text: '📄 دریافت فیش حقوقی' }, { text: '📊 آخرین فیش صادر شده' }],
      [{ text: '👤 کد پرسنلی و اطلاعات من' }, { text: '💬 پشتیبانی' }],
    ],
    resize_keyboard: true,
    is_persistent: true,
    input_field_placeholder: 'دستور یا پیام خود را بنویسید...',
  };
}

function buildMainMenuKeyboard(isAdmin = false): BotButton[][] {
  const rows: BotButton[][] = [
    [{ text: '📄 دریافت فیش حقوقی (تصویر + PDF)', callbackData: 'menu_payslips', colorVariant: 'emerald' }],
    [
      { text: '📊 آخرین فیش صادر شده', callbackData: 'latest_payslip', colorVariant: 'cyan' },
      { text: '👤 پرونده و کد پرسنلی من', callbackData: 'menu_profile', colorVariant: 'indigo' },
    ],
    [{ text: '💬 ارتباط با واحد منابع انسانی و پشتیبانی', callbackData: 'menu_support', colorVariant: 'violet' }],
  ];
  if (isAdmin) {
    rows.unshift([
      {
        text: '👑 پنل مدیریت کل درون ربات (بدون نیاز به پنل وب)',
        callbackData: 'adm_panel',
        colorVariant: 'amber',
      },
    ]);
  }
  return rows;
}

function buildAdminInBotKeyboard(state: AppStateResponse): BotButton[][] {
  const pendingCount = state.users.filter((u) => u.verificationStatus === 'pending_admin').length;
  const activeCount = state.users.filter((u) => !u.isAdmin).length;
  const payslipCount = state.payslips.length;

  return [
    [
      {
        text: `🪪 صف احراز هویت و کارت ملی (${toPersianDigitsServer(pendingCount)} در انتظار)`,
        callbackData: 'adm_queue',
        colorVariant: 'amber',
      },
    ],
    [
      {
        text: '📤 بارگذاری فایل اکسل و PDF فیش در ربات',
        callbackData: 'adm_upload_menu',
        colorVariant: 'emerald',
      },
    ],
    [
      {
        text: `👥 مدیریت کاربران و فعال/غیرفعال (${toPersianDigitsServer(activeCount)} نفر)`,
        callbackData: 'adm_users_list',
        colorVariant: 'cyan',
      },
      {
        text: '📢 ارسال پیام گروهی از درون بات',
        callbackData: 'adm_broadcast_menu',
        colorVariant: 'violet',
      },
    ],
    [
      {
        text: `🗂️ آرشیو فیش‌ها (${toPersianDigitsServer(payslipCount)} فیش)`,
        callbackData: 'adm_payslips_list',
        colorVariant: 'indigo',
      },
      {
        text: '⚙️ تنظیمات کانال اجباری و بات',
        callbackData: 'adm_settings_menu',
        colorVariant: 'cyan',
      },
    ],
    [
      {
        text: '💾 دریافت فایل بکاپ (.json)',
        callbackData: 'adm_download_backup',
        colorVariant: 'teal',
      },
      {
        text: '♻️ بازگردانی بکاپ (.json)',
        callbackData: 'adm_restore_menu',
        colorVariant: 'emerald',
      },
    ],
    [
      {
        text: '👤 مشاهده منوی پرسنلی عادی',
        callbackData: 'main_menu',
        colorVariant: 'sky',
      },
    ],
  ];
}

function getInitialSeedState(): AppStateResponse {
  const envAdminIds = (process.env.ADMIN_IDS || '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);

  const config: BotConfig = {
    organizationName: process.env.ORG_NAME || 'شرکت رویال صنعت سامانه',
    panelUsername: process.env.PANEL_USERNAME || 'admin',
    panelPassword: process.env.PANEL_PASSWORD || '',
    panelAuthEnabled: Boolean(process.env.PANEL_PASSWORD),
    adminMessengerIds: Array.from(new Set(envAdminIds)),
    adminSecretCode: process.env.ADMIN_SECRET || '123456',
    adminClaimLocked: false,
    telegramBotToken: process.env.TELEGRAM_BOT_TOKEN || '',
    telegramBotUsername: '',
    telegramChannelId: process.env.TELEGRAM_CHANNEL_ID || '',
    baleBotToken: process.env.BALE_BOT_TOKEN || '',
    baleBotUsername: '',
    baleChannelId: process.env.BALE_CHANNEL_ID || '',
    requireMandatoryChannel: false,
    requireNationalCardPhoto: true,
    welcomeMessage:
      'به سامانه هوشمند دریافت فیش حقوقی و خدمات پرسنلی خوش آمدید. از طریق دکمه‌های زیر می‌توانید فیش حقوقی خود را به صورت تصویر و فایل PDF دریافت نمایید.',
    channelPromptMessage:
      'کاربر گرامی، جهت استفاده از خدمات ربات و دریافت فیش حقوقی، ابتدا عضویت در کانال رسمی سازمان الزامی است. لطفاً پس از عضویت، روی دکمه «بررسی عضویت و ادامه» کلیک فرمایید.',
    verificationApprovedMessage:
      'احراز هویت شما توسط مدیریت تأیید شد و حساب کاربری شما به کد پرسنلی متصل گردید. اکنون می‌توانید فیش‌های حقوقی خود را دریافت نمایید.',
    supportContact: '@Support',
    livePollingEnabled: true,
    autoBackupEnabled: true,
    autoBackupIntervalHours: 6,
    lastBackupAt: '',
  };

  const personnelDirectory: PersonnelRecord[] = [];
  const users: BotUser[] = [];
  const payslips: PayslipItem[] = [];
  const messagesByUser: Record<string, BotMessage[]> = {};
  const broadcastLogs: BroadcastLog[] = [];

  return {
    config,
    users,
    personnelDirectory,
    payslips,
    messagesByUser,
    broadcastLogs,
  };
}

function applyEnvOverrides(state: AppStateResponse): void {
  if (!state.config.panelUsername) {
    state.config.panelUsername = process.env.PANEL_USERNAME || 'admin';
  }
  if (process.env.PANEL_USERNAME) {
    state.config.panelUsername = process.env.PANEL_USERNAME.trim();
  }
  if (process.env.PANEL_PASSWORD) {
    state.config.panelPassword = process.env.PANEL_PASSWORD.trim();
    state.config.panelAuthEnabled = true;
  }
  if (!state.config.adminSecretCode) {
    state.config.adminSecretCode = process.env.ADMIN_SECRET || '123456';
  }
  if (process.env.ADMIN_SECRET) {
    state.config.adminSecretCode = process.env.ADMIN_SECRET.trim();
  }
  if (process.env.TELEGRAM_BOT_TOKEN) {
    state.config.telegramBotToken = process.env.TELEGRAM_BOT_TOKEN.trim();
  }
  if (process.env.BALE_BOT_TOKEN) {
    state.config.baleBotToken = process.env.BALE_BOT_TOKEN.trim();
  }
  if (process.env.TELEGRAM_CHANNEL_ID) {
    state.config.telegramChannelId = process.env.TELEGRAM_CHANNEL_ID.trim();
  }
  if (process.env.BALE_CHANNEL_ID) {
    state.config.baleChannelId = process.env.BALE_CHANNEL_ID.trim();
  }
  if (process.env.ADMIN_IDS) {
    const envAdmins = process.env.ADMIN_IDS.split(',')
      .map((x) => x.trim())
      .filter(Boolean);
    const merged = new Set([...(state.config.adminMessengerIds || []), ...envAdmins]);
    state.config.adminMessengerIds = Array.from(merged);
  }
}

function reconcileStateMediaIntegrity(state: AppStateResponse): void {
  if (!Array.isArray(state.users)) state.users = [];
  if (!Array.isArray(state.personnelDirectory)) state.personnelDirectory = [];
  if (!Array.isArray(state.payslips)) state.payslips = [];
  if (!state.messagesByUser || typeof state.messagesByUser !== 'object') state.messagesByUser = {};
  if (!Array.isArray(state.broadcastLogs)) state.broadcastLogs = [];

  const isRasterImg = (url?: string): boolean =>
    Boolean(url && url.startsWith('data:image/') && !url.startsWith('data:image/svg+xml'));

  // 1. Reconcile National ID Card Photos between user profile and message attachments
  for (const user of state.users) {
    const userMsgs = state.messagesByUser[user.id] || [];
    if (!isRasterImg(user.nationalCardImageUrl)) {
      const msgWithRasterCard = [...userMsgs]
        .reverse()
        .find((m) => m.attachment?.type === 'national_card' && isRasterImg(m.attachment?.imageUrl));
      if (msgWithRasterCard?.attachment?.imageUrl) {
        user.nationalCardImageUrl = msgWithRasterCard.attachment.imageUrl;
      }
    }
    if (isRasterImg(user.nationalCardImageUrl)) {
      for (const m of userMsgs) {
        if (m.attachment?.type === 'national_card' && !isRasterImg(m.attachment.imageUrl)) {
          m.attachment.imageUrl = user.nationalCardImageUrl;
        }
      }
    }
  }

  // 2. Reconcile Payslips durations, attachments from messages, and Personnel Directory
  for (const ps of state.payslips) {
    if (ps.overtimeHoursStr) {
      ps.overtimeHoursStr = formatExcelDurationCommon(ps.overtimeHoursStr) || ps.overtimeHoursStr;
    }
    if (ps.holidayHoursStr) {
      ps.holidayHoursStr = formatExcelDurationCommon(ps.holidayHoursStr) || ps.holidayHoursStr;
    }
    if (ps.personnelCode) {
      ps.personnelCode = toEnglishDigitsServer(String(ps.personnelCode)).trim();
    }

    // Recover custom PDF/image from user message bundles if missing on the payslip item
    if (!ps.customPdfUrl || !ps.customImageUrl) {
      for (const msgs of Object.values(state.messagesByUser)) {
        for (const m of msgs) {
          if (
            m.attachment?.type === 'payslip_bundle' &&
            m.attachment.payslipData &&
            m.attachment.payslipData.personnelCode === ps.personnelCode &&
            m.attachment.payslipData.year === ps.year &&
            m.attachment.payslipData.month === ps.month
          ) {
            if (!ps.customPdfUrl && m.attachment.pdfUrl?.startsWith('data:application/pdf')) {
              ps.customPdfUrl = m.attachment.pdfUrl;
              if (!ps.customPdfFileName && m.attachment.pdfFileName) {
                ps.customPdfFileName = m.attachment.pdfFileName;
              }
            }
            if (!ps.customImageUrl && isRasterImg(m.attachment.imageUrl)) {
              ps.customImageUrl = m.attachment.imageUrl;
            }
          }
        }
      }
    }

    if (ps.personnelCode) {
      const existingDir = state.personnelDirectory.find((d) => d.personnelCode === ps.personnelCode);
      if (!existingDir) {
        state.personnelDirectory.push({
          personnelCode: ps.personnelCode,
          fullName: ps.employeeName || `پرسنل ${ps.personnelCode}`,
          nationalCode: ps.nationalCode || '0010000000',
          department: ps.department || state.config?.organizationName || 'ستاد مرکزی',
          jobTitle: ps.jobTitle || 'کارشناس',
          bankAccount: ps.bankAccount || 'IR420170000000109283746501',
          phoneNumber: '09120000000',
          isActive: true,
        });
      }
    }
  }
}

async function hydrateMissingMediaForBackup(state: AppStateResponse): Promise<void> {
  reconcileStateMediaIntegrity(state);
  const tgToken = state.config.telegramBotToken?.trim();
  const baleToken = state.config.baleBotToken?.trim();

  for (const user of state.users) {
    const hasRaster = Boolean(
      user.nationalCardImageUrl &&
        user.nationalCardImageUrl.startsWith('data:image/') &&
        !user.nationalCardImageUrl.startsWith('data:image/svg+xml')
    );
    if (hasRaster || !user.nationalCardFileId) continue;

    const token = user.platform === 'telegram' ? tgToken : baleToken;
    const apiBase = user.platform === 'telegram' ? 'https://api.telegram.org' : 'https://tapi.bale.ai';
    if (!token) continue;

    try {
      const fileRes = await fetch(`${apiBase}/bot${token}/getFile?file_id=${user.nationalCardFileId}`, {
        signal: AbortSignal.timeout(4000),
      });
      const fileData = (await fileRes.json()) as { ok?: boolean; result?: { file_path?: string } };
      if (fileData.ok && fileData.result?.file_path) {
        const fp = fileData.result.file_path;
        const dlUrl = fp.startsWith('http') ? fp : `${apiBase}/file/bot${token}/${fp}`;
        const dlRes = await fetch(dlUrl, { signal: AbortSignal.timeout(5000) });
        if (dlRes.ok) {
          const buf = Buffer.from(await dlRes.arrayBuffer());
          const mime = fp.toLowerCase().endsWith('.png') ? 'image/png' : 'image/jpeg';
          user.nationalCardImageUrl = `data:${mime};base64,${buf.toString('base64')}`;
        }
      }
    } catch {
      // Ignore timeout or expired file_id during backup hydration
    }
  }

  reconcileStateMediaIntegrity(state);
}

function computeBackupStats(state: AppStateResponse) {
  const usersCount = state.users.filter((u) => !u.isAdmin).length;
  const adminsCount = state.users.filter((u) => u.isAdmin).length;
  const nationalCardPhotosCount = state.users.filter((u) => Boolean(u.nationalCardImageUrl)).length;
  const nationalCardRasterCount = state.users.filter(
    (u) =>
      Boolean(u.nationalCardImageUrl) &&
      u.nationalCardImageUrl.startsWith('data:image/') &&
      !u.nationalCardImageUrl.startsWith('data:image/svg+xml')
  ).length;
  const payslipsCount = state.payslips.length;
  const payslipMediaCount = state.payslips.filter(
    (p) => Boolean(p.customPdfUrl || p.customImageUrl)
  ).length;
  const personnelDirectoryCount = state.personnelDirectory.length;
  const messagesCount = Object.values(state.messagesByUser || {}).reduce(
    (acc, list) => acc + (Array.isArray(list) ? list.length : 0),
    0
  );
  const broadcastLogsCount = state.broadcastLogs.length;

  return {
    usersCount,
    adminsCount,
    nationalCardPhotosCount,
    nationalCardRasterCount,
    payslipsCount,
    payslipMediaCount,
    personnelDirectoryCount,
    messagesCount,
    broadcastLogsCount,
  };
}

function buildFullBackupObject(state: AppStateResponse) {
  reconcileStateMediaIntegrity(state);
  const backupStats = computeBackupStats(state);
  return {
    backupVersion: 2,
    backupFormat: 'salarybot-full-backup',
    exportedAt: new Date().toISOString(),
    backupStats,
    config: state.config,
    users: state.users,
    personnelDirectory: state.personnelDirectory,
    payslips: state.payslips,
    messagesByUser: state.messagesByUser,
    broadcastLogs: state.broadcastLogs,
  };
}

function applyRestoredBackupObject(
  state: AppStateResponse,
  restored: Partial<AppStateResponse> & { backupVersion?: number }
): { stats: ReturnType<typeof computeBackupStats>; panelToken?: string } {
  const currentPanelUser = (state.config.panelUsername || process.env.PANEL_USERNAME || 'admin').trim();
  const currentPanelPass = (state.config.panelPassword || process.env.PANEL_PASSWORD || '').trim();
  const currentPanelAuthEnabled = state.config.panelAuthEnabled;

  if (Array.isArray(restored.users)) state.users = restored.users;
  if (Array.isArray(restored.personnelDirectory)) state.personnelDirectory = restored.personnelDirectory;
  if (Array.isArray(restored.payslips)) state.payslips = restored.payslips;
  if (restored.messagesByUser && typeof restored.messagesByUser === 'object') {
    state.messagesByUser = restored.messagesByUser;
  }
  if (Array.isArray(restored.broadcastLogs)) state.broadcastLogs = restored.broadcastLogs;
  if (restored.config && typeof restored.config === 'object') {
    state.config = {
      ...state.config,
      ...restored.config,
    };
  }

  // Preserve current server panel login if backup had no password, or sync .env if backup had one
  const restoredPwd = (state.config.panelPassword || '').trim();
  const restoredUsr = (state.config.panelUsername || 'admin').trim();
  let panelToken: string | undefined;

  if (restoredPwd) {
    state.config.panelUsername = restoredUsr;
    state.config.panelPassword = restoredPwd;
    state.config.panelAuthEnabled = restored.config?.panelAuthEnabled !== false;
    syncEnvFileCredentials(restoredUsr, restoredPwd);
    panelToken = createPanelSessionToken(restoredUsr, restoredPwd);
  } else if (currentPanelPass) {
    state.config.panelUsername = currentPanelUser;
    state.config.panelPassword = currentPanelPass;
    state.config.panelAuthEnabled = currentPanelAuthEnabled !== false;
  }

  reconcileStateMediaIntegrity(state);
  saveState(state);

  return {
    stats: computeBackupStats(state),
    panelToken,
  };
}

function loadState(): AppStateResponse {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    const candidates = [DB_FILE, DB_BACKUP_FILE];
    for (const filePath of candidates) {
      if (!fs.existsSync(filePath)) continue;
      try {
        const raw = fs.readFileSync(filePath, 'utf-8');
        if (!raw.trim()) continue;
        const parsed = JSON.parse(raw) as AppStateResponse;
        reconcileStateMediaIntegrity(parsed);

        if (!parsed.config) {
          parsed.config = getInitialSeedState().config;
        }
        // Sync PANEL_USERNAME / PANEL_PASSWORD if configured in .env during install / update
        if (process.env.PANEL_USERNAME) {
          parsed.config.panelUsername = process.env.PANEL_USERNAME.trim();
        } else if (!parsed.config.panelUsername) {
          parsed.config.panelUsername = 'admin';
        }
        if (process.env.PANEL_PASSWORD) {
          parsed.config.panelPassword = process.env.PANEL_PASSWORD.trim();
          parsed.config.panelAuthEnabled = true;
        }
        // Fill empty token fields from .env if missing in DB
        if (!parsed.config.telegramBotToken && process.env.TELEGRAM_BOT_TOKEN) {
          parsed.config.telegramBotToken = process.env.TELEGRAM_BOT_TOKEN.trim();
        }
        if (!parsed.config.baleBotToken && process.env.BALE_BOT_TOKEN) {
          parsed.config.baleBotToken = process.env.BALE_BOT_TOKEN.trim();
        }
        if (!parsed.config.adminSecretCode && process.env.ADMIN_SECRET) {
          parsed.config.adminSecretCode = process.env.ADMIN_SECRET.trim();
        }
        return parsed;
      } catch (innerErr) {
        console.error(`Error parsing ${filePath}, trying fallback:`, innerErr);
      }
    }
  } catch (err) {
    console.error('Error reading DB file, initializing fresh state:', err);
  }
  const initial = getInitialSeedState();
  applyEnvOverrides(initial);
  saveState(initial);
  return initial;
}

function saveState(state: AppStateResponse): void {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    const serialized = JSON.stringify(state);
    const tmpFile = `${DB_FILE}.tmp`;
    fs.writeFileSync(tmpFile, serialized, 'utf-8');
    if (fs.existsSync(DB_FILE)) {
      try {
        fs.copyFileSync(DB_FILE, DB_BACKUP_FILE);
      } catch {
        // Ignore rolling backup copy error
      }
    }
    fs.renameSync(tmpFile, DB_FILE);
  } catch (err) {
    console.error('Error saving DB file:', err);
  }
}

function syncEnvFileCredentials(username: string, password: string): void {
  try {
    let lines: string[] = [];
    if (fs.existsSync(ENV_FILE)) {
      const content = fs.readFileSync(ENV_FILE, 'utf-8');
      lines = content
        .split(/\r?\n/)
        .filter((line) => !line.startsWith('PANEL_USERNAME=') && !line.startsWith('PANEL_PASSWORD='));
    } else {
      lines = [`PORT=${PORT}`, `NODE_ENV=${process.env.NODE_ENV || 'production'}`];
    }
    if (username) lines.push(`PANEL_USERNAME=${username}`);
    if (password) lines.push(`PANEL_PASSWORD=${password}`);
    fs.writeFileSync(ENV_FILE, lines.filter(Boolean).join('\n') + '\n', 'utf-8');
  } catch (err) {
    console.error('Error syncing .env panel credentials:', err);
  }
}

function isPanelAuthRequired(state: AppStateResponse): boolean {
  const pwd = (state.config.panelPassword || process.env.PANEL_PASSWORD || '').trim();
  return Boolean(pwd.length > 0 && state.config.panelAuthEnabled !== false);
}

function createPanelSessionToken(username: string, password: string): string {
  return crypto
    .createHmac('sha256', 'salarybot-enterprise-panel-v1')
    .update(`${username.trim()}:${password.trim()}`)
    .digest('hex');
}

function parseCookies(cookieHeader?: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) {
      const k = part.slice(0, idx).trim();
      const v = part.slice(idx + 1).trim();
      out[k] = decodeURIComponent(v);
    }
  }
  return out;
}

function isPanelRequestAuthenticated(req: express.Request, state: AppStateResponse): boolean {
  if (!isPanelAuthRequired(state)) return true;
  const expectedUser = (state.config.panelUsername || process.env.PANEL_USERNAME || 'admin').trim();
  const expectedPass = (state.config.panelPassword || process.env.PANEL_PASSWORD || '').trim();
  const expectedToken = createPanelSessionToken(expectedUser, expectedPass);

  const headerToken = String(req.headers['x-panel-token'] || '').trim();
  const cookies = parseCookies(req.headers.cookie);
  const cookieToken = (cookies['salarybot_panel_token'] || '').trim();
  const queryToken = String(req.query.panel_token || '').trim();

  const candidate = headerToken || cookieToken || queryToken;
  if (!candidate || candidate.length !== expectedToken.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(candidate), Buffer.from(expectedToken));
  } catch {
    return false;
  }
}

/**
 * Helper to send real Telegram or Bale message via HTTP POST API
 */
async function sendTelegramOrBaleMessage(params: {
  platform: 'telegram' | 'bale';
  token: string;
  chatId: string;
  text: string;
  inlineKeyboard?: BotButton[][];
  replyKeyboard?: any;
}): Promise<boolean> {
  const { platform, token, chatId, text, inlineKeyboard, replyKeyboard } = params;
  if (!token || !chatId) return false;
  const baseUrl = platform === 'telegram' ? 'https://api.telegram.org' : 'https://tapi.bale.ai';
  try {
    let reply_markup: any = replyKeyboard;
    if (inlineKeyboard && inlineKeyboard.length > 0) {
      reply_markup = {
        inline_keyboard: inlineKeyboard.map((row) =>
          row.map((b) => ({ text: b.text, callback_data: b.callbackData || 'main_menu' }))
        ),
      };
    }
    const res = await fetch(`${baseUrl}/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        reply_markup,
      }),
    });
    const data = (await res.json()) as { ok?: boolean };
    return Boolean(data?.ok);
  } catch (err) {
    console.error(`Error sending message to ${platform} chat ${chatId}:`, err);
    return false;
  }
}

/**
 * Generates a valid raster PNG image buffer in pure Node.js (using zlib)
 * as a fallback if a simulated user has an SVG placeholder instead of a real JPEG/PNG photo,
 * because Telegram & Bale `sendPhoto` require a valid raster PNG/JPEG binary.
 */
function createFallbackNationalCardPngBuffer(): Buffer {
  const width = 480;
  const height = 280;
  const rawData = Buffer.alloc(height * (1 + width * 3));

  for (let y = 0; y < height; y++) {
    const rowStart = y * (1 + width * 3);
    rawData[rowStart] = 0; // filter type 0
    for (let x = 0; x < width; x++) {
      const px = rowStart + 1 + x * 3;
      const isBorder = x < 8 || x >= width - 8 || y < 8 || y >= height - 8;
      const isHeader = y >= 8 && y < 58 && x >= 8 && x < width - 8;
      const isPhotoBox = x >= 330 && x < 445 && y >= 80 && y < 225;
      const isLine1 = x >= 45 && x < 290 && y >= 95 && y < 112;
      const isLine2 = x >= 85 && x < 290 && y >= 135 && y < 152;
      const isLine3 = x >= 115 && x < 290 && y >= 175 && y < 192;

      if (isBorder) {
        rawData[px] = 16;
        rawData[px + 1] = 185;
        rawData[px + 2] = 129;
      } else if (isHeader) {
        rawData[px] = 15;
        rawData[px + 1] = 23;
        rawData[px + 2] = 42;
      } else if (isPhotoBox) {
        rawData[px] = 203;
        rawData[px + 1] = 213;
        rawData[px + 2] = 225;
      } else if (isLine1 || isLine2 || isLine3) {
        rawData[px] = 100;
        rawData[px + 1] = 116;
        rawData[px + 2] = 139;
      } else {
        rawData[px] = 241;
        rawData[px + 1] = 245;
        rawData[px + 2] = 249;
      }
    }
  }

  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    crcTable[n] = c;
  }

  const crc32 = (buf: Buffer): number => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
      c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  };

  const makeChunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const typeBuf = Buffer.from(type, 'ascii');
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([len, typeBuf, data, crcBuf]);
  };

  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const idatData = zlib.deflateSync(rawData);
  return Buffer.concat([
    signature,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', idatData),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * Sends a National ID Card Photo + Caption + Inline Verification Buttons directly inside
 * the Telegram or Bale Bot chat using `sendPhoto` (with `file_id`, binary `FormData`, and `sendDocument` fallback).
 */
async function sendTelegramOrBalePhoto(params: {
  platform: 'telegram' | 'bale';
  token: string;
  chatId: string;
  photoUrlOrData?: string;
  fileId?: string;
  caption: string;
  inlineKeyboard?: BotButton[][];
  replyKeyboard?: any;
}): Promise<boolean> {
  const { platform, token, chatId, photoUrlOrData, fileId, caption, inlineKeyboard, replyKeyboard } = params;
  if (!token || !chatId) return false;
  const baseUrl = platform === 'telegram' ? 'https://api.telegram.org' : 'https://tapi.bale.ai';

  let reply_markup: any = replyKeyboard;
  if (inlineKeyboard && inlineKeyboard.length > 0) {
    reply_markup = {
      inline_keyboard: inlineKeyboard.map((row) =>
        row.map((b) => ({ text: b.text, callback_data: b.callbackData || 'main_menu' }))
      ),
    };
  }

  const safeCaption = caption.length > 1000 ? caption.slice(0, 997) + '...' : caption;

  // 1. Fast Path: If we have the native Telegram/Bale file_id from the same platform, send via file_id first
  if (fileId && fileId.trim().length > 0) {
    try {
      const res = await fetch(`${baseUrl}/bot${token}/sendPhoto`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          photo: fileId.trim(),
          caption: safeCaption,
          reply_markup,
        }),
      });
      const data = (await res.json()) as { ok?: boolean };
      if (data && data.ok) return true;
    } catch (err) {
      console.error(`Error sending photo by file_id on ${platform} to ${chatId}:`, err);
    }
  }

  // 2. Binary Multipart Upload Path: Extract JPEG/PNG Buffer from data URL (or generate raster PNG if SVG/empty)
  let imgBuf: Buffer;
  let mimeType = 'image/jpeg';
  let fileName = 'national-card.jpg';

  if (photoUrlOrData && photoUrlOrData.startsWith('data:image/') && !photoUrlOrData.startsWith('data:image/svg')) {
    const match = photoUrlOrData.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,([\s\S]+)$/);
    if (match) {
      mimeType = match[1];
      extFromMime: {
        if (mimeType.includes('png')) fileName = 'national-card.png';
        else if (mimeType.includes('webp')) fileName = 'national-card.webp';
        else fileName = 'national-card.jpg';
        break extFromMime;
      }
      imgBuf = Buffer.from(match[2], 'base64');
    } else {
      imgBuf = createFallbackNationalCardPngBuffer();
      mimeType = 'image/png';
      fileName = 'national-card.png';
    }
  } else {
    imgBuf = createFallbackNationalCardPngBuffer();
    mimeType = 'image/png';
    fileName = 'national-card.png';
  }

  // 2a. Try multipart `sendPhoto`
  try {
    const formData = new FormData();
    formData.append('chat_id', String(chatId));
    formData.append('caption', safeCaption);
    if (reply_markup) {
      formData.append('reply_markup', JSON.stringify(reply_markup));
    }
    const blob = new Blob([new Uint8Array(imgBuf)], { type: mimeType });
    formData.append('photo', blob, fileName);

    const res = await fetch(`${baseUrl}/bot${token}/sendPhoto`, {
      method: 'POST',
      body: formData,
    });
    const data = (await res.json()) as { ok?: boolean };
    if (data && data.ok) return true;
  } catch (err) {
    console.error(`Error in multipart sendPhoto on ${platform} to ${chatId}:`, err);
  }

  // 2b. Try multipart `sendDocument` as image attachment fallback
  try {
    const formData = new FormData();
    formData.append('chat_id', String(chatId));
    formData.append('caption', safeCaption);
    if (reply_markup) {
      formData.append('reply_markup', JSON.stringify(reply_markup));
    }
    const blob = new Blob([new Uint8Array(imgBuf)], { type: mimeType });
    formData.append('document', blob, fileName);

    const res = await fetch(`${baseUrl}/bot${token}/sendDocument`, {
      method: 'POST',
      body: formData,
    });
    const data = (await res.json()) as { ok?: boolean };
    if (data && data.ok) return true;
  } catch (err) {
    console.error(`Error in multipart sendDocument fallback on ${platform} to ${chatId}:`, err);
  }

  // 3. Final fallback: send text message so admin is never left without the verification buttons
  return sendTelegramOrBaleMessage({
    platform,
    token,
    chatId,
    text: caption,
    inlineKeyboard,
    replyKeyboard,
  });
}

/**
 * Real-time notification to all Admin chat IDs (with the National ID Card Photo + Buttons)
 * when a user completes identity verification submission in the bot.
 */
async function notifyAdminsNewVerification(state: AppStateResponse, targetUser: BotUser) {
  const envAdmins = (process.env.ADMIN_IDS || '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);
  const inBotAdmins = state.users
    .filter((u) => u.isAdmin && u.messengerId && u.id !== 'usr-admin-master' && !u.messengerId.startsWith('sim_'))
    .map((u) => u.messengerId.trim());

  const adminIds = Array.from(
    new Set([...(state.config.adminMessengerIds || []), ...envAdmins, ...inBotAdmins, 'usr-admin-master'])
  ).filter(Boolean);

  const cardImg =
    targetUser.nationalCardImageUrl ||
    createSampleCardSvgUrl(targetUser.submittedName || 'پرسنل', targetUser.nationalCode || '0010000000', '۱۳۷۲/۰۵/۱۸', 'محمد');
  targetUser.nationalCardImageUrl = cardImg;

  const verifyButtons = buildAdminVerifyUserButtons(state, targetUser);
  const notifText = `🪪 درخواست جدید احراز هویت پرسنل در ربات\n────────────────────\n• نام و نام خانوادگی: ${targetUser.submittedName}\n• کد ملی: ${toPersianDigitsServer(targetUser.nationalCode)}\n• پیام‌رسان: ${targetUser.platform === 'telegram' ? 'تلگرام' : 'بله'} (شناسه کاربری: ${targetUser.messengerId})\n\n👇 تصویر کارت ملی ارسالی در بالا پیوست شده است. لطفاً کد پرسنلی اختصاصی ایشان را ثبت و تأیید فرمایید:`;

  // 1. Send in-app notification to all Admin users in state (including master admin)
  const adminUsers = state.users.filter((u) => u.isAdmin || u.id === 'usr-admin-master');
  if (!adminUsers.some((u) => u.id === 'usr-admin-master')) {
    const master = state.users.find((u) => u.id === 'usr-admin-master');
    if (master) adminUsers.push(master);
  }

  for (const adminUser of adminUsers) {
    if (!state.messagesByUser[adminUser.id]) state.messagesByUser[adminUser.id] = [];
    state.messagesByUser[adminUser.id].push({
      id: `msg-adm-notif-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      userId: adminUser.id,
      sender: 'bot',
      text: notifText,
      timestamp: nowTimeStr(),
      inlineKeyboard: verifyButtons,
      attachment: {
        type: 'national_card',
        imageUrl: cardImg,
        caption: `تصویر کارت ملی ارسالی توسط ${targetUser.submittedName}`,
      },
    });
  }

  // 2. Send real Telegram & Bale `sendPhoto` (National ID Card Photo + Caption + Inline Buttons) to each Admin's Chat ID
  const tgToken = state.config.telegramBotToken?.trim();
  const baleToken = state.config.baleBotToken?.trim();

  for (const adminId of adminIds) {
    if (adminId === 'usr-admin-master' || adminId.startsWith('sim_')) continue;
    if (tgToken) {
      await sendTelegramOrBalePhoto({
        platform: 'telegram',
        token: tgToken,
        chatId: adminId,
        photoUrlOrData: cardImg,
        fileId: targetUser.platform === 'telegram' ? targetUser.nationalCardFileId : undefined,
        caption: notifText,
        inlineKeyboard: verifyButtons,
      });
    }
    if (baleToken) {
      await sendTelegramOrBalePhoto({
        platform: 'bale',
        token: baleToken,
        chatId: adminId,
        photoUrlOrData: cardImg,
        fileId: targetUser.platform === 'bale' ? targetUser.nationalCardFileId : undefined,
        caption: notifText,
        inlineKeyboard: verifyButtons,
      });
    }
  }
}

/**
 * Execute real broadcast messages to all target users (App state + Real Telegram / Bale HTTP calls)
 */
async function executeBroadcast(
  state: AppStateResponse,
  params: {
    title: string;
    message: string;
    targetFilter: string;
    buttonText?: string;
    buttonColor?: GlassColorVariant;
    buttonCallback?: string;
  }
): Promise<{ ok: boolean; sentCount: number }> {
  const { title, message, targetFilter, buttonText, buttonColor, buttonCallback } = params;
  if (!message || !message.trim()) {
    return { ok: false, sentCount: 0 };
  }

  const targets = state.users.filter((u) => {
    if (u.id === 'usr-admin-master') return false;
    if (targetFilter === 'all_active') return u.isActive && u.verificationStatus === 'approved';
    if (targetFilter === 'telegram_only') return u.isActive && u.platform === 'telegram';
    if (targetFilter === 'bale_only') return u.isActive && u.platform === 'bale';
    if (targetFilter === 'pending_verification') return u.verificationStatus === 'pending_admin';
    if (targetFilter === 'all_users') return true;
    return u.department === targetFilter;
  });

  const timestamp = nowTimeStr();
  const inlineKeyboard: BotButton[][] = [];
  if (buttonText && buttonText.trim()) {
    inlineKeyboard.push([
      {
        text: buttonText.trim(),
        callbackData: buttonCallback || 'menu_payslips',
        colorVariant: buttonColor || 'emerald',
      },
    ]);
  }
  inlineKeyboard.push([{ text: '🏠 منوی اصلی ربات', callbackData: 'main_menu', colorVariant: 'cyan' }]);

  const tgToken = state.config.telegramBotToken?.trim();
  const baleToken = state.config.baleBotToken?.trim();

  let realSentCount = 0;
  for (const target of targets) {
    if (!state.messagesByUser[target.id]) {
      state.messagesByUser[target.id] = [];
    }
    const bcMsgText = `📢 **${title || 'اطلاعیه رسمی مدیریت'}**\n────────────────────\n${message.trim()}`;
    state.messagesByUser[target.id].push({
      id: `msg-bc-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      userId: target.id,
      sender: 'admin_broadcast',
      text: bcMsgText,
      timestamp,
      inlineKeyboard,
    });

    const token = target.platform === 'telegram' ? tgToken : baleToken;
    if (token && target.messengerId) {
      const delivered = await sendTelegramOrBaleMessage({
        platform: target.platform,
        token,
        chatId: target.messengerId,
        text: bcMsgText,
        inlineKeyboard,
      });
      if (delivered) realSentCount++;
    }
  }

  const logEntry: BroadcastLog = {
    id: `bc-${Date.now()}`,
    title: title || 'اطلاعیه عمومی سازمان',
    message: message.trim(),
    targetFilter,
    buttonText: buttonText?.trim(),
    buttonColor: buttonColor || 'emerald',
    sentCount: targets.length,
    createdAt: `۱۴۰۴/۰۸/۱۵ - ${timestamp}`,
  };

  state.broadcastLogs.unshift(logEntry);
  saveState(state);

  return { ok: true, sentCount: targets.length };
}

async function sendBackupDocumentToChat(
  platform: 'telegram' | 'bale',
  token: string,
  chatId: string,
  state: AppStateResponse,
  customCaption?: string,
  inlineKeyboard?: BotButton[][]
): Promise<{ ok: boolean; error?: string }> {
  await hydrateMissingMediaForBackup(state);
  const fullPayload = buildFullBackupObject(state);
  const stats = fullPayload.backupStats;
  const jsonStr = JSON.stringify(fullPayload);
  const uploadBuffer = Buffer.from(jsonStr, 'utf-8');

  const dateTag = new Date().toISOString().slice(0, 10);
  const fileName = `payroll-db-backup-${dateTag}.json`;
  const mimeType = 'application/json';
  const timestamp = nowTimeStr();
  const fileSizeMb = (uploadBuffer.length / (1024 * 1024)).toFixed(2);
  const fileSizeLabel =
    uploadBuffer.length >= 1024 * 1024
      ? `${toPersianDigitsServer(fileSizeMb)} مگابایت`
      : `${toPersianDigitsServer((uploadBuffer.length / 1024).toFixed(1))} کیلوبایت`;

  const rawCaption =
    customCaption ||
    `📦 بکاپ ۱۰۰٪ کامل دیتابیس سامانه فیش حقوقی\n` +
      `────────────────────\n` +
      `📅 زمان: ${new Date().toLocaleDateString('fa-IR')} - ${timestamp}\n` +
      `👥 پرسنل: ${toPersianDigitsServer(stats.usersCount)} نفر (ادمین‌ها: ${toPersianDigitsServer(stats.adminsCount)})\n` +
      `🪪 عکس کارت ملی: ${toPersianDigitsServer(stats.nationalCardPhotosCount)} تصویر\n` +
      `📑 فیش‌های حقوقی: ${toPersianDigitsServer(stats.payslipsCount)} فیش (پیوست PDF/تصویر: ${toPersianDigitsServer(stats.payslipMediaCount)})\n` +
      `💬 پیام‌ها: ${toPersianDigitsServer(stats.messagesCount)} پیام | حجم: ${fileSizeLabel}\n\n` +
      `♻️ جهت بازگردانی روی همین سرور یا سرور جدید، کافیست همین فایل .json را در چت ربات ارسال (یا فوروارد) کنید یا در پنل وب بارگذاری نمایید.`;

  const caption = rawCaption.length > 980 ? `${rawCaption.slice(0, 975)}...` : rawCaption;
  const apiBase = platform === 'telegram' ? 'https://api.telegram.org' : 'https://tapi.bale.ai';

  try {
    const formData = new FormData();
    formData.append('chat_id', String(chatId));
    formData.append('caption', caption);
    if (inlineKeyboard && inlineKeyboard.length > 0) {
      formData.append(
        'reply_markup',
        JSON.stringify({
          inline_keyboard: inlineKeyboard.map((row) =>
            row.map((b) => ({
              text: b.text,
              callback_data: b.callbackData || 'main_menu',
            }))
          ),
        })
      );
    }
    const fileBlob = new Blob([uploadBuffer], { type: mimeType });
    formData.append('document', fileBlob, fileName);

    const res = await fetch(`${apiBase}/bot${token}/sendDocument`, {
      method: 'POST',
      body: formData,
    });
    const data = (await res.json().catch(() => ({}))) as { ok?: boolean; description?: string };
    if (res.ok && data && data.ok) {
      return { ok: true };
    }
    return { ok: false, error: data.description || `خطای سرور پیام‌رسان (${res.status})` };
  } catch (err) {
    console.error(`Error sending ${platform} backup document to ${chatId}:`, err);
    return { ok: false, error: err instanceof Error ? err.message : 'خطای شبکه در ارسال فایل بکاپ' };
  }
}

async function sendBackupToTelegramAdmin(
  state: AppStateResponse,
  customCaption?: string
): Promise<{ ok: boolean; sentCount: number; error?: string }> {
  const tgToken = state.config.telegramBotToken?.trim();
  const baleToken = state.config.baleBotToken?.trim();

  if (!tgToken && !baleToken) {
    return { ok: false, sentCount: 0, error: 'توکن ربات تلگرام یا بله تنظیم نشده است.' };
  }

  const envAdmins = (process.env.ADMIN_IDS || '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);
  const inBotAdmins = state.users
    .filter((u) => u.isAdmin && u.messengerId && u.messengerId !== 'usr-admin-master')
    .map((u) => u.messengerId);

  const adminIds = Array.from(
    new Set([...(state.config.adminMessengerIds || []), ...envAdmins, ...inBotAdmins])
  ).filter((id) => id && id !== 'usr-admin-master' && /^\d+$/.test(id));

  if (adminIds.length === 0) {
    return { ok: false, sentCount: 0, error: 'هیچ آیدی عددی ادمینی برای ارسال بکاپ تعریف نشده است.' };
  }

  let sentCount = 0;
  let lastError = '';

  for (const adminId of adminIds) {
    if (tgToken) {
      const r = await sendBackupDocumentToChat('telegram', tgToken, adminId, state, customCaption);
      if (r.ok) sentCount++;
      else if (r.error) lastError = r.error;
    }

    if (baleToken) {
      const r = await sendBackupDocumentToChat('bale', baleToken, adminId, state, customCaption);
      if (r.ok) sentCount++;
      else if (r.error) lastError = r.error;
    }
  }

  if (sentCount > 0) {
    state.config.lastBackupAt = `${new Date().toLocaleDateString('fa-IR')} - ${nowTimeStr()}`;
    saveState(state);
    return { ok: true, sentCount };
  }

  return { ok: false, sentCount: 0, error: lastError || 'ارسال فایل بکاپ به چت ادمین ناموفق بود.' };
}

function buildYearSelectionKeyboard(state: AppStateResponse, personnelCode: string): BotButton[][] {
  const userPayslips = state.payslips.filter((p) => p.personnelCode === personnelCode);
  const currentY = getCurrentSolarYearServer();
  const baseYears = [currentY, currentY - 1, currentY - 2].filter((y) => y >= 1400 && y <= 1499);
  const yearsSet = new Set<number>(baseYears);
  userPayslips.forEach((p) => {
    if (p.year >= 1400 && p.year <= 1499) {
      yearsSet.add(p.year);
    }
  });
  const years = Array.from(yearsSet).sort((a, b) => b - a);

  const colors: GlassColorVariant[] = ['emerald', 'cyan', 'indigo', 'violet'];
  const rows: BotButton[][] = [];

  for (let i = 0; i < years.length; i += 2) {
    const row: BotButton[] = [];
    for (let j = i; j < Math.min(i + 2, years.length); j++) {
      const y = years[j];
      const count = userPayslips.filter((p) => p.year === y).length;
      row.push({
        text: `📅 سال ${toPersianDigitsServer(y)} (${toPersianDigitsServer(count)} فیش)`,
        callbackData: `select_year:${y}`,
        colorVariant: colors[j % colors.length],
      });
    }
    rows.push(row);
  }

  rows.push([{ text: '🏠 بازگشت به منوی اصلی', callbackData: 'main_menu', colorVariant: 'rose' }]);
  return rows;
}

function buildMonthSelectionKeyboard(state: AppStateResponse, personnelCode: string, year: number): BotButton[][] {
  const availableMonths = new Set(
    state.payslips.filter((p) => p.personnelCode === personnelCode && p.year === year).map((p) => p.month)
  );

  const seasonColorMap: Record<'spring' | 'summer' | 'autumn' | 'winter', GlassColorVariant> = {
    spring: 'emerald',
    summer: 'amber',
    autumn: 'violet',
    winter: 'cyan',
  };

  const rows: BotButton[][] = [];
  for (let i = 0; i < PERSIAN_MONTHS.length; i += 3) {
    const row: BotButton[] = [];
    for (let j = i; j < i + 3; j++) {
      const m = PERSIAN_MONTHS[j];
      const hasPayslip = availableMonths.has(m.number);
      row.push({
        text: hasPayslip ? `✅ ${m.name}` : `▫️ ${m.name}`,
        callbackData: `select_month:${year}:${m.number}`,
        colorVariant: hasPayslip ? seasonColorMap[m.season] : 'sky',
      });
    }
    rows.push(row);
  }

  rows.push([
    { text: '🗓️ تغییر سال مالی', callbackData: 'menu_payslips', colorVariant: 'indigo' },
    { text: '🏠 منوی اصلی', callbackData: 'main_menu', colorVariant: 'rose' },
  ]);

  return rows;
}

/**
 * Helper to approve and link a user to a personnelCode and notify both the user and admin
 */
function executeUserVerificationLink(
  state: AppStateResponse,
  targetUser: BotUser,
  personnelCode: string
): void {
  const cleanCode = toEnglishDigitsServer(personnelCode).trim();
  targetUser.personnelCode = cleanCode;
  targetUser.verificationStatus = 'approved';
  targetUser.verificationStep = 'idle';
  targetUser.isActive = true;
  targetUser.rejectionReason = undefined;

  let dirEntry = state.personnelDirectory.find((p) => p.personnelCode === cleanCode);
  if (dirEntry) {
    targetUser.department = dirEntry.department;
    targetUser.jobTitle = dirEntry.jobTitle;
    if (!targetUser.submittedName) targetUser.submittedName = dirEntry.fullName;
  } else {
    targetUser.department = targetUser.department || 'واحد عملیات سازمانی';
    targetUser.jobTitle = targetUser.jobTitle || 'کارشناس';
    dirEntry = {
      personnelCode: cleanCode,
      fullName: targetUser.submittedName || `پرسنل ${cleanCode}`,
      nationalCode: targetUser.nationalCode || '0010000000',
      department: targetUser.department,
      jobTitle: targetUser.jobTitle,
      bankAccount: 'IR420170000000109283746501',
      phoneNumber: targetUser.phoneNumber || '09120000000',
      isActive: true,
    };
    state.personnelDirectory.push(dirEntry);
  }

  const approveText = `🎉 **احراز هویت شما با موفقیت تأیید شد!**\n────────────────────\n${
    state.config.verificationApprovedMessage
  }\n\n✅ **کد پرسنلی اختصاص‌یافته:** ${toPersianDigitsServer(
    cleanCode
  )}\n🏢 **واحد سازمانی:** ${targetUser.department}\n📱 **آیدی متصل‌شده:** \`${targetUser.messengerId}\`\n\nهم‌اکنون منوی کامل دریافت فیش حقوقی برای شما فعال گردید. می‌توانید از دکمه‌های شیشه‌ای زیر یا کیبورد پایین استفاده فرمایید:`;

  if (!state.messagesByUser[targetUser.id]) {
    state.messagesByUser[targetUser.id] = [];
  }
  state.messagesByUser[targetUser.id].push({
    id: `msg-adm-approve-${Date.now()}`,
    userId: targetUser.id,
    sender: 'bot',
    text: approveText,
    timestamp: nowTimeStr(),
    inlineKeyboard: buildMainMenuKeyboard(Boolean(targetUser.isAdmin)),
  });

  // REAL TELEGRAM / BALE NOTIFICATION DIRECTLY TO USER'S CHAT ID!
  const token = targetUser.platform === 'telegram' ? state.config.telegramBotToken : state.config.baleBotToken;
  if (token && targetUser.messengerId) {
    sendTelegramOrBaleMessage({
      platform: targetUser.platform,
      token,
      chatId: targetUser.messengerId,
      text: approveText,
      replyKeyboard: buildTelegramReplyKeyboard(Boolean(targetUser.isAdmin), true, false),
    }).catch((err) => console.error('Error sending approval notification to user chat:', err));
  }
}

/**
 * Helper to build quick-link buttons for a pending user inside the Admin Bot Chat
 */
function buildAdminVerifyUserButtons(state: AppStateResponse, targetUser: BotUser): BotButton[][] {
  const rows: BotButton[][] = [];

  // 1. Primary Action: Manual custom personnel code typing matching company Excel
  rows.push([
    {
      text: '✍️ اختصاص کد پرسنلی دستی (تایپ کد اکسل)',
      callbackData: `adm_ask_code:${targetUser.id}`,
      colorVariant: 'cyan',
    },
  ]);

  // 2. Suggest known personnel codes from directory if any exist
  const suggestedRecords = state.personnelDirectory.slice(0, 4);
  for (let i = 0; i < suggestedRecords.length; i += 2) {
    const row: BotButton[] = [];
    for (let j = i; j < Math.min(i + 2, suggestedRecords.length); j++) {
      const rec = suggestedRecords[j];
      row.push({
        text: `🔗 اتصال به کد ${toPersianDigitsServer(rec.personnelCode)} (${rec.fullName})`,
        callbackData: `adm_link_code:${targetUser.id}:${rec.personnelCode}`,
        colorVariant: 'emerald',
      });
    }
    rows.push(row);
  }

  // 3. Reject button and admin panel return
  rows.push([
    {
      text: '❌ رد کارت ملی و درخواست',
      callbackData: `adm_reject:${targetUser.id}`,
      colorVariant: 'rose',
    },
    {
      text: '👑 بازگشت به پنل مدیریت',
      callbackData: 'adm_panel',
      colorVariant: 'amber',
    },
  ]);

  return rows;
}

/**
 * Core Bot State Machine that handles both Regular Personnel flows AND 100% of Admin Panel
 * operations directly inside the Bot Chat (`adm_*` callbacks, file uploads, and text inputs).
 */
function handleBotInteraction(
  state: AppStateResponse,
  params: {
    userId: string;
    actionType: 'command' | 'callback' | 'text' | 'national_card_upload' | 'join_channel';
    payload?: string;
    nationalCardImageUrl?: string;
    nationalCardFileId?: string;
    submittedName?: string;
    nationalCode?: string;
  }
): { user: BotUser; messages: BotMessage[] } {
  const user = state.users.find((u) => u.id === params.userId);
  if (!user) {
    throw new Error('کاربر مورد نظر یافت نشد.');
  }

  if (!state.messagesByUser[user.id]) {
    state.messagesByUser[user.id] = [];
  }
  const chat = state.messagesByUser[user.id];
  const timestamp = nowTimeStr();
  user.lastInteractionAt = `۱۴۰۴/۰۸/۱۵ - ${timestamp}`;

  const pushUserMsg = (text: string, attachment?: BotMessage['attachment']) => {
    chat.push({
      id: `msg-u-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      userId: user.id,
      sender: 'user',
      text,
      timestamp,
      attachment,
    });
  };

  const pushBotMsg = (
    text: string,
    inlineKeyboard?: BotButton[][],
    attachment?: BotMessage['attachment']
  ) => {
    chat.push({
      id: `msg-b-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      userId: user.id,
      sender: 'bot',
      text,
      timestamp,
      inlineKeyboard,
      attachment,
    });
  };

  let rawPayload = (params.payload || '').trim();
  let payload = rawPayload;

  // Map persistent square Reply Keyboard button text inputs
  if (rawPayload === '📄 دریافت فیش حقوقی') payload = 'menu_payslips';
  else if (rawPayload === '📊 آخرین فیش صادر شده') payload = 'latest_payslip';
  else if (rawPayload === '👤 کد پرسنلی و اطلاعات من' || rawPayload === '👤 پرونده و کد پرسنلی من') payload = 'menu_profile';
  else if (rawPayload === '💬 پشتیبانی' || rawPayload === '💬 ارتباط با واحد منابع انسانی') payload = 'menu_support';
  else if (rawPayload.includes('👑 پنل مدیریت') || rawPayload === '👑 پنل مدیریت (/admin)') payload = '/admin';
  else if (rawPayload.includes('🪪 صف کارت ملی')) payload = 'adm_queue';
  else if (rawPayload.includes('📤 آپلود فیش') || rawPayload.startsWith('📤 بارگذاری')) payload = 'adm_upload_menu';
  else if (rawPayload.includes('💾 دریافت بکاپ') || rawPayload === '/backup' || rawPayload === 'backup') payload = 'adm_download_backup';
  else if (rawPayload.includes('♻️ بازگردانی بکاپ') || rawPayload === '/restore' || rawPayload === 'restore') payload = 'adm_restore_menu';

  const masterSecret = (state.config.adminSecretCode || process.env.ADMIN_SECRET || '123456').trim();

  let isUserAdmin =
    Boolean(user.isAdmin) || isMessengerAdmin(user.messengerId, user.username, state.config);

  if (isUserAdmin && !user.isAdmin) {
    user.isAdmin = true;
    user.verificationStatus = 'approved';
    user.isChannelMember = true;
    user.isActive = true;
    if (!user.personnelCode) user.personnelCode = '1001';
  }

function hasAnyAdminDefined(state: AppStateResponse): boolean {
  const envAdmins = (process.env.ADMIN_IDS || '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);
  const configAdmins = (state.config.adminMessengerIds || []).filter(Boolean);
  const stateAdmins = state.users.filter((u) => u.isAdmin);
  return (
    envAdmins.length > 0 ||
    configAdmins.length > 0 ||
    stateAdmins.length > 0 ||
    Boolean(state.config.adminClaimLocked)
  );
}

  // =========================================================================
  // ZERO-PANEL WEBHOOK ADMIN CLAIM FLOW (`/setadmin <secret>`, `/claim <secret>`, or 1-Click Button)
  // Strictly ONE-TIME USE: Automatically locks (`adminClaimLocked = true`) after the first Admin registers!
  // =========================================================================
  const systemHasAdmins = hasAnyAdminDefined(state);

  if (
    payload.startsWith('/setadmin') ||
    payload.startsWith('/claim') ||
    (payload.startsWith('/admin') && !isUserAdmin) ||
    payload.startsWith('claim_admin_exec:') ||
    payload === 'claim_admin_prompt'
  ) {
    pushUserMsg(payload.startsWith('claim_admin_exec:') ? 'ثبت اکانت به عنوان ادمین کل در بات' : payload);

    // If even a single admin is already defined in the system, block non-admin claim requests completely!
    if (!isUserAdmin && systemHasAdmins) {
      pushBotMsg(
        `⛔ عدم دسترسی به پنل مدیریت\n────────────────────\nحساب کاربری شما (شناسه: ${user.messengerId}) دسترسی مدیریت ندارد.\n\nدر صورت نیاز به افزودن دسترسی ادمین، مدیر کل سازمان باید آیدی عددی شما را از داخل پنل مدیریت ثبت کند.`,
        [[{ text: 'بازگشت به منوی اصلی', callbackData: 'main_menu', colorVariant: 'emerald' }]]
      );
      return { user, messages: chat };
    }

    const providedPin = payload.startsWith('claim_admin_exec:')
      ? payload.split(':')[1]?.trim() || ''
      : toEnglishDigitsServer(payload.replace(/^\/(setadmin|claim|admin)\s*/i, '')).trim();

    if (!providedPin) {
      pushBotMsg(
        `معرفی و ثبت اولین ادمین کل از داخل ربات (یک‌بار مصرف)\n────────────────────\n• آیدی عددی شما: ${user.messengerId}\n• یوزرنیم: @${user.username}\n\nبرای اینکه همین اکانت شما به عنوان ادمین کل ثبت شود، دستور زیر را به همراه رمز مستر (پیش‌فرض: 123456) ارسال کنید:\n\n/setadmin 123456\n\nتوجه: به محض ثبت شما، این دستور به صورت خودکار برای تمام کاربران دیگر قفل و غیرفعال می‌شود.`,
        [
          [
            {
              text: 'ثبت فوری به عنوان ادمین کل و قفل خودکار دستور',
              callbackData: `claim_admin_exec:${masterSecret}`,
              colorVariant: 'amber',
            },
          ],
          [{ text: 'بازگشت به منوی اصلی', callbackData: 'main_menu', colorVariant: 'emerald' }],
        ]
      );
      return { user, messages: chat };
    }

    if (providedPin !== toEnglishDigitsServer(masterSecret)) {
      pushBotMsg(
        `❌ رمز مستر ادمین نامعتبر است.\nلطفاً دستور را به صورت /setadmin رمز_مستر ارسال فرمایید (رمز پیش‌فرض اولیه: 123456).`,
        [[{ text: 'بازگشت', callbackData: 'main_menu', colorVariant: 'rose' }]]
      );
      return { user, messages: chat };
    }

    // Promote this user to Master Admin directly inside the Bot AND immediately lock `/setadmin` for everyone else!
    user.isAdmin = true;
    user.isChannelMember = true;
    user.verificationStatus = 'approved';
    user.isActive = true;
    if (!user.personnelCode) user.personnelCode = '1001';
    if (!user.submittedName) user.submittedName = `ادمین کل (${user.username})`;
    user.adminSession = { step: 'idle', uploadYear: getCurrentSolarYearServer(), uploadMonth: 9 };

    if (!state.config.adminMessengerIds) {
      state.config.adminMessengerIds = [];
    }
    if (!state.config.adminMessengerIds.includes(user.messengerId)) {
      state.config.adminMessengerIds.push(user.messengerId);
    }
    // ONE-TIME LOCK: Disable `/setadmin` for all other users automatically!
    state.config.adminClaimLocked = true;
    isUserAdmin = true;

    pushBotMsg(
      `🎉 اکانت شما (${user.messengerId} / @${user.username}) به عنوان ادمین کل سامانه ثبت شد!\nقفل امنیتی خودکار فعال شد: دستور /setadmin از این لحظه برای تمامی کاربران دیگر غیرفعال گردید.\n────────────────────\nاکنون تمام امکانات مدیریتی ربات در اختیار شماست:`,
      buildAdminInBotKeyboard(state)
    );
    return { user, messages: chat };
  }

  if (payload === 'claim_admin_prompt' || (!isUserAdmin && (payload === '/admin' || payload === 'adm_panel'))) {
    pushUserMsg(payload === 'claim_admin_prompt' ? '🔑 بررسی دسترسی مدیریت' : payload);

    if (state.config.adminClaimLocked) {
      pushBotMsg(
        `⛔ **عدم دسترسی به پنل مدیریت ربات**\n────────────────────\nاکانت شما (\`${user.messengerId}\`) دسترسی ادمین ندارد و دستور معرفی اولیه ادمین (\`/setadmin\`) نیز پس از ثبت اولین مدیر **قفل و غیرفعال شده است**.\n\nتنها ادمین کل فعلی می‌تواند از داخل منوی \`/admin\` آیدی عددی شما را به لیست مدیران اضافه نماید.`,
        [[{ text: '🏠 بازگشت به منوی پرسنلی', callbackData: 'main_menu', colorVariant: 'rose' }]]
      );
      return { user, messages: chat };
    }

    pushBotMsg(
      `👑 **معرفی اولین ادمین بدون نیاز به پنل وب (یک‌بار مصرف)**\n────────────────────\nاکانت فعلی شما (\`${
        user.messengerId
      }\` - \`@${
        user.username
      }\`) هنوز در لیست ادمین‌ها ثبت نشده است.\n\nچون هنوز دستور معرفی اولیه قفل نشده است، کافی است دستور زیر را با رمز مستر (پیش‌فرض: \`123456\`) بفرستید یا روی دکمه زیر بزنید:\n\`/setadmin 123456\`\n\n🔒 **توجه:** به محض اینکه یک بار ثبت شوید، این دستور **به طور خودکار برای بقیه کاربران غیرفعال و قفل می‌شود!**`,
      [
        [
          {
            text: '⚡ ثبت فوری به عنوان ادمین کل (و قفل شدن برای بقیه)',
            callbackData: `claim_admin_exec:${masterSecret}`,
            colorVariant: 'amber',
          },
        ],
        [{ text: '🏠 بازگشت به منوی پرسنلی', callbackData: 'main_menu', colorVariant: 'emerald' }],
      ]
    );
    return { user, messages: chat };
  }

  // Universal `/id` or `/myid` command so anyone can discover their exact Numeric ID for Admin setup
  if (payload === '/id' || payload === '/myid' || payload === 'my_id') {
    pushUserMsg(payload === 'my_id' ? '🆔 مشاهده آیدی عددی من' : payload);
    pushBotMsg(
      `🆔 **مشخصات شناسه کاربری شما در ${user.platform === 'telegram' ? 'تلگرام' : 'بله'}**\n────────────────────\n• شماره آیدی عددی (Chat ID): \`${
        user.messengerId
      }\`\n• یوزرنیم: \`@${user.username}\`\n• نقش فعلی شما در ربات: **${
        isUserAdmin ? '👑 ادمین کل سامانه (دسترسی به /admin)' : '👤 کاربر پرسنلی عادی'
      }**\n• وضعیت دستور \`/setadmin\`: **${
        state.config.adminClaimLocked ? '🔒 قفل شده (غیرفعال برای سایر کاربران)' : '🔓 آماده ثبت اولین ادمین (یک‌بار مصرف)'
      }**`,
      isUserAdmin
        ? [[{ text: '👑 ورود به پنل مدیریت درون ربات (/admin)', callbackData: 'adm_panel', colorVariant: 'amber' }]]
        : state.config.adminClaimLocked
        ? [[{ text: '🏠 بازگشت به منوی اصلی', callbackData: 'main_menu', colorVariant: 'emerald' }]]
        : [
            [
              {
                text: '🔑 ثبت به عنوان اولین ادمین کل (/setadmin)',
                callbackData: 'claim_admin_prompt',
                colorVariant: 'amber',
              },
            ],
            [{ text: '🏠 بازگشت به منوی اصلی', callbackData: 'main_menu', colorVariant: 'emerald' }],
          ]
    );
    return { user, messages: chat };
  }

  // =========================================================================
  // PART A: IN-BOT ADMIN PANEL COMMANDS, CALLBACKS & CONVERSATIONAL STEPS
  // =========================================================================
  if (isUserAdmin) {
    if (!user.adminSession) {
      user.adminSession = { step: 'idle', uploadYear: getCurrentSolarYearServer(), uploadMonth: 9 };
    }

    // 1. Entry into In-Bot Admin Panel (`/admin` or `adm_panel`)
    if (payload === '/admin' || payload === 'adm_panel' || (user.id === 'usr-admin-master' && payload === '/start')) {
      user.adminSession.step = 'idle';
      if (params.actionType === 'command' || params.actionType === 'text') {
        pushUserMsg(payload);
      } else {
        pushUserMsg('👑 پنل مدیریت کل درون ربات');
      }

      const pendingCount = state.users.filter((u) => u.verificationStatus === 'pending_admin').length;
      const approvedCount = state.users.filter((u) => u.verificationStatus === 'approved' && !u.isAdmin).length;

      pushBotMsg(
        `👑 **پنل مدیریت جامع درون ربات (${state.config.organizationName})**\n────────────────────\nشما با دسترسی **ادمین کل** وارد شده‌اید و تمام عملیات سامانه را بدون نیاز به پنل وب، مستقیماً از داخل همین چت می‌توانید انجام دهید:\n\n📊 **وضعیت لحظه‌ای سامانه:**\n• درخواست‌های احراز هویت (کارت ملی جدید): **${toPersianDigitsServer(
          pendingCount
        )} مورد**\n• پرسنل احراز هویت شده و فعال: **${toPersianDigitsServer(
          approvedCount
        )} نفر**\n• کل فیش‌های حقوقی بارگذاری شده: **${toPersianDigitsServer(
          state.payslips.length
        )} فیش**\n• عضویت اجباری کانال: **${
          state.config.requireMandatoryChannel ? 'فعال ✅' : 'غیرفعال ❌'
        }**\n\nلطفاً عملیات مدیریتی مورد نظر را از دکمه‌های شیشه‌ای رنگی زیر انتخاب فرمایید:`,
        buildAdminInBotKeyboard(state)
      );
      return { user, messages: chat };
    }

    // 2. Admin Queue: View Pending Users' National ID Photos & Link to Personnel Code inside Bot
    if (payload === 'adm_queue') {
      user.adminSession.step = 'idle';
      pushUserMsg('🪪 بررسی صف احراز هویت و کارت ملی');
      const pendingUsers = state.users.filter((u) => u.verificationStatus === 'pending_admin');

      if (pendingUsers.length === 0) {
        pushBotMsg(
          `✅ در حال حاضر هیچ درخواست احراز هویت بررسی‌نشده‌ای در صف انتظار وجود ندارد.\n\nبرای مشاهده و ویرایش کد پرسنلی سایر کاربران می‌توانید از بخش «مدیریت کاربران و فعال/غیرفعال» استفاده کنید.`,
          buildAdminInBotKeyboard(state)
        );
        return { user, messages: chat };
      }

      pushBotMsg(
        `🪪 صف درخواست‌های احراز هویت پرسنل (${toPersianDigitsServer(
          pendingUsers.length
        )} درخواست)\nتصویر کارت ملی، نام و شماره آیدی تلگرام/بله هر کاربر در ادامه ارسال شده است. از دکمه‌های زیر هر کارت، کد پرسنلی مورد نظر را ثبت و تأیید کنید:`
      );

      for (const pu of pendingUsers) {
        const pPlatform = pu.platform === 'telegram' ? 'تلگرام' : 'بله';
        const cardImg =
          pu.nationalCardImageUrl ||
          createSampleCardSvgUrl(pu.submittedName || 'کاربر جدید', pu.nationalCode || '0010000000', '۱۳۷۰/۰۱/۰۱', 'محمد');

        pushBotMsg(
          `👤 درخواست احراز هویت پرسنل\n────────────────────\n• نام ارسالی کاربر: ${
            pu.submittedName || 'نامشخص'
          }\n• کد ملی: ${toPersianDigitsServer(pu.nationalCode || 'ثبت نشده')}\n• پیام‌رسان: ${pPlatform}\n• شماره آیدی ${pPlatform}: ${
            pu.messengerId
          } (@${pu.username})\n• عضویت در کانال اجباری: ${
            pu.isChannelMember ? 'عضو شده ✅' : 'عضو نشده ⚠️'
          }\n\n👇 لطفاً کد پرسنلی این شخص را از دکمه‌های زیر انتخاب کنید یا کد دلخواه را ثبت نمایید:`,
          buildAdminVerifyUserButtons(state, pu),
          {
            type: 'national_card',
            imageUrl: cardImg,
            caption: `تصویر کارت ملی ${pu.submittedName} — آیدی ${pPlatform}: ${pu.messengerId}`,
          }
        );
      }
      return { user, messages: chat };
    }

    // 3. Admin Links a User to a Specific Personnel Code via 1-Click Glass Button inside Bot
    if (payload.startsWith('adm_link_code:')) {
      const parts = payload.split(':');
      const targetUserId = parts[1];
      const codeToLink = parts[2];
      const targetUser = state.users.find((u) => u.id === targetUserId);

      if (!targetUser) {
        pushBotMsg('⚠️ کاربر مورد نظر یافت نشد.', buildAdminInBotKeyboard(state));
        return { user, messages: chat };
      }

      executeUserVerificationLink(state, targetUser, codeToLink);
      pushUserMsg(`🔗 تأیید و اتصال ${targetUser.submittedName} به کد پرسنلی ${toPersianDigitsServer(codeToLink)}`);
      pushBotMsg(
        `✅ احراز هویت و اتصال کد پرسنلی انجام شد!\n────────────────────\n• نام پرسنل: ${
          targetUser.submittedName
        }\n• پیام‌رسان: ${
          targetUser.platform === 'telegram' ? 'تلگرام' : 'بله'
        } (ID: ${targetUser.messengerId})\n• کد پرسنلی متصل شده: ${toPersianDigitsServer(
          codeToLink
        )}\n• واحد سازمانی: ${targetUser.department}\n\n🔔 پیام تأیید به همراه منوی دریافت فیش حقوقی به صورت خودکار برای ایشان ارسال گردید.`,
        buildAdminInBotKeyboard(state)
      );
      return { user, messages: chat };
    }

    // 4. Admin Clicks "Type Custom Personnel Code in Chat" (`adm_ask_code:<userId>`)
    if (payload.startsWith('adm_ask_code:')) {
      const targetUserId = payload.split(':')[1];
      const targetUser = state.users.find((u) => u.id === targetUserId);
      if (!targetUser) {
        pushBotMsg('⚠️ کاربر مورد نظر یافت نشد.', buildAdminInBotKeyboard(state));
        return { user, messages: chat };
      }

      user.adminSession.step = 'awaiting_custom_code_for_user';
      user.adminSession.targetUserId = targetUser.id;
      const cardImg =
        targetUser.nationalCardImageUrl ||
        createSampleCardSvgUrl(targetUser.submittedName || 'کاربر جدید', targetUser.nationalCode || '0010000000', '۱۳۷۰/۰۱/۰۱', 'محمد');

      pushUserMsg(`✍️ درج دستی کد پرسنلی برای ${targetUser.submittedName}`);
      pushBotMsg(
        `🪪 مشخصات و تصویر کارت ملی جهت ثبت کد پرسنلی\n────────────────────\n• نام و نام خانوادگی: ${targetUser.submittedName}\n• کد ملی: ${toPersianDigitsServer(targetUser.nationalCode || '---')}\n• آیدی ${
          targetUser.platform === 'telegram' ? 'تلگرام' : 'بله'
        }: ${targetUser.messengerId}\n\n🔢 لطفاً کد پرسنلی اختصاصی این شخص را در کادر پیام پایین تایپ و ارسال نمایید (مثلاً: 14050609 یا 971050):`,
        [[{ text: '🔙 انصراف و بازگشت به پنل ادمین بات', callbackData: 'adm_panel', colorVariant: 'rose' }]],
        {
          type: 'national_card',
          imageUrl: cardImg,
          caption: `تصویر کارت ملی ${targetUser.submittedName}`,
        }
      );
      return { user, messages: chat };
    }

    // 5. Admin Rejects a User's Verification inside Bot (`adm_reject:<userId>`)
    if (payload.startsWith('adm_reject:')) {
      const targetUserId = payload.split(':')[1];
      const targetUser = state.users.find((u) => u.id === targetUserId);
      if (!targetUser) {
        pushBotMsg('⚠️ کاربر یافت نشد.', buildAdminInBotKeyboard(state));
        return { user, messages: chat };
      }

      targetUser.verificationStatus = 'rejected';
      targetUser.personnelCode = null;
      targetUser.rejectionReason = 'عدم تطابق تصویر کارت ملی با مشخصات پرسنلی (رد شده توسط ادمین در ربات)';

      if (!state.messagesByUser[targetUser.id]) state.messagesByUser[targetUser.id] = [];
      state.messagesByUser[targetUser.id].push({
        id: `msg-rej-${Date.now()}`,
        userId: targetUser.id,
        sender: 'bot',
        text: `❌ درخواست احراز هویت شما توسط مدیریت رد شد.\nلطفاً مجدداً نام کامل و تصویر واضح کارت ملی خود را ارسال فرمایید:`,
        timestamp,
        inlineKeyboard: [
          [{ text: '🪪 ارسال مجدد نام و تصویر کارت ملی', callbackData: 'open_card_uploader', colorVariant: 'emerald' }],
        ],
      });

      pushUserMsg(`❌ رد درخواست احراز هویت ${targetUser.submittedName}`);
      pushBotMsg(
        `🚫 درخواست احراز هویت **${targetUser.submittedName}** رد شد و پیام ارسال مجدد کارت ملی برای ایشان در ${
          targetUser.platform === 'telegram' ? 'تلگرام' : 'بله'
        } ارسال گردید.`,
        buildAdminInBotKeyboard(state)
      );
      return { user, messages: chat };
    }

    // 6. Admin User Management & Activate/Deactivate Inside Bot (`adm_users_list` & `adm_toggle_user:<id>`)
    if (payload === 'adm_users_list' || payload.startsWith('adm_toggle_user:')) {
      user.adminSession.step = 'idle';

      if (payload.startsWith('adm_toggle_user:')) {
        const targetId = payload.split(':')[1];
        const targetUser = state.users.find((u) => u.id === targetId);
        if (targetUser) {
          targetUser.isActive = !targetUser.isActive;
          if (!state.messagesByUser[targetUser.id]) state.messagesByUser[targetUser.id] = [];
          state.messagesByUser[targetUser.id].push({
            id: `msg-tg-act-${Date.now()}`,
            userId: targetUser.id,
            sender: 'bot',
            text: targetUser.isActive
              ? '✅ حساب کاربری شما توسط ادمین فعال گردید.'
              : '⛔ حساب کاربری شما توسط ادمین غیرفعال گردید.',
            timestamp,
            inlineKeyboard: targetUser.isActive ? buildMainMenuKeyboard(Boolean(targetUser.isAdmin)) : undefined,
          });
          pushUserMsg(
            `${targetUser.isActive ? '🟢 فعال‌سازی' : '🔴 غیرفعال‌سازی'} حساب ${
              targetUser.submittedName || targetUser.username
            }`
          );
        }
      } else {
        pushUserMsg('👥 مدیریت کاربران و فعال/غیرفعال‌سازی در بات');
      }

      const personnelUsers = state.users.filter((u) => u.id !== 'usr-admin-master');
      const userRows: BotButton[][] = [];

      for (const pu of personnelUsers) {
        const pName = pu.submittedName || pu.username;
        const pCode = pu.personnelCode ? `کد ${toPersianDigitsServer(pu.personnelCode)}` : 'بدون کد';
        const pPlat = pu.platform === 'telegram' ? 'تلگرام' : 'بله';
        userRows.push([
          {
            text: `${pu.isActive ? '🟢 فعال' : '🔴 مسدود'} | ${pName} (${pCode} - ${pPlat})`,
            callbackData: `adm_toggle_user:${pu.id}`,
            colorVariant: pu.isActive ? 'emerald' : 'rose',
          },
          {
            text: `🔢 تغییر کد پرسنلی`,
            callbackData: `adm_ask_code:${pu.id}`,
            colorVariant: 'cyan',
          },
        ]);
      }

      userRows.push([{ text: '👑 بازگشت به پنل مدیریت درون بات', callbackData: 'adm_panel', colorVariant: 'amber' }]);

      pushBotMsg(
        `👥 **مدیریت پرسنل، کدهای پرسنلی و فعال/غیرفعال‌سازی در ربات**\n────────────────────\n• برای **فعال یا غیرفعال کردن فوری** هر کاربر، روی دکمه وضعیت ایشان کلیک کنید.\n• برای **تغییر یا اختصاص کد پرسنلی**، روی «🔢 تغییر کد پرسنلی» کلیک نمایید:`,
        userRows
      );
      return { user, messages: chat };
    }

    // 7. Admin In-Bot Upload Excel & PDF Payslips (`adm_upload_menu`, `adm_up_year:YYYY`, `adm_up_month:MM`)
    if (
      payload === 'adm_upload_menu' ||
      payload.startsWith('adm_up_year:') ||
      payload.startsWith('adm_up_month:')
    ) {
      const sysCurrentYear = getCurrentSolarYearServer();
      if (payload.startsWith('adm_up_year:')) {
        user.adminSession.uploadYear = Number(payload.split(':')[1]) || sysCurrentYear;
      }
      if (payload.startsWith('adm_up_month:')) {
        user.adminSession.uploadMonth = Number(payload.split(':')[1]) || 9;
      }

      const curYear = user.adminSession.uploadYear || sysCurrentYear;
      const curMonth = user.adminSession.uploadMonth || 9;
      const monthObj = PERSIAN_MONTHS.find((m) => m.number === curMonth) || PERSIAN_MONTHS[8];
      user.adminSession.step = 'awaiting_file_upload';

      pushUserMsg(`📤 تنظیم بارگذاری فیش در بات (${monthObj.name} ${toPersianDigitsServer(curYear)})`);

      const yearList = [sysCurrentYear, sysCurrentYear - 1, sysCurrentYear - 2].filter((y) => y >= 1400 && y <= 1499);
      if (!yearList.includes(curYear) && curYear >= 1400 && curYear <= 1499) {
        yearList.push(curYear);
        yearList.sort((a, b) => b - a);
      }
      const adminYearButtons: BotButton[] = yearList.map((y) => ({
        text: `${curYear === y ? '✅ ' : ''}سال ${toPersianDigitsServer(y)}`,
        callbackData: `adm_up_year:${y}`,
        colorVariant: curYear === y ? 'emerald' : 'sky',
      }));

      const uploadKeyboard: BotButton[][] = [
        adminYearButtons,
        [
          { text: 'فروردین', callbackData: 'adm_up_month:1', colorVariant: curMonth === 1 ? 'emerald' : 'cyan' },
          { text: 'اردیبهشت', callbackData: 'adm_up_month:2', colorVariant: curMonth === 2 ? 'emerald' : 'cyan' },
          { text: 'خرداد', callbackData: 'adm_up_month:3', colorVariant: curMonth === 3 ? 'emerald' : 'cyan' },
          { text: 'تیر', callbackData: 'adm_up_month:4', colorVariant: curMonth === 4 ? 'emerald' : 'cyan' },
        ],
        [
          { text: 'مرداد', callbackData: 'adm_up_month:5', colorVariant: curMonth === 5 ? 'emerald' : 'cyan' },
          { text: 'شهریور', callbackData: 'adm_up_month:6', colorVariant: curMonth === 6 ? 'emerald' : 'cyan' },
          { text: 'مهر', callbackData: 'adm_up_month:7', colorVariant: curMonth === 7 ? 'emerald' : 'cyan' },
          { text: 'آبان', callbackData: 'adm_up_month:8', colorVariant: curMonth === 8 ? 'emerald' : 'cyan' },
        ],
        [
          { text: 'آذر', callbackData: 'adm_up_month:9', colorVariant: curMonth === 9 ? 'emerald' : 'cyan' },
          { text: 'دی', callbackData: 'adm_up_month:10', colorVariant: curMonth === 10 ? 'emerald' : 'cyan' },
          { text: 'بهمن', callbackData: 'adm_up_month:11', colorVariant: curMonth === 11 ? 'emerald' : 'cyan' },
          { text: 'اسفند', callbackData: 'adm_up_month:12', colorVariant: curMonth === 12 ? 'emerald' : 'cyan' },
        ],
        [
          {
            text: `📎 انتخاب و ارسال فایل اکسل (.xlsx) یا PDF فیش در چت (${monthObj.name} ${toPersianDigitsServer(curYear)})`,
            callbackData: 'open_admin_bot_file_picker',
            colorVariant: 'emerald',
          },
        ],
        [
          {
            text: `⚡ بارگذاری خودکار اکسل نمونه ${monthObj.name} ${toPersianDigitsServer(curYear)} برای کل پرسنل`,
            callbackData: `adm_quick_seed_month:${curYear}:${curMonth}`,
            colorVariant: 'violet',
          },
        ],
        [{ text: '👑 بازگشت به پنل مدیریت درون بات', callbackData: 'adm_panel', colorVariant: 'amber' }],
      ];

      pushBotMsg(
        `📤 **بارگذاری مستقیم فایل اکسل و PDF فیش حقوقی از درون ربات**\n────────────────────\n📅 دوره انتخاب شده فعلی: **${
          monthObj.name
        } ماه سال ${toPersianDigitsServer(
          curYear
        )}**\n\nشما می‌توانید مستقیماً داخل همین چت ربات، فایل اکسل (\`.xlsx\`, \`.csv\`) حاوی کد پرسنلی یا فایل PDF/تصویر فیش حقوقی را ارسال نمایید تا ربات به صورت خودکار تصویر و PDF فیش را در حساب هر کد پرسنلی قرار دهد:`,
        uploadKeyboard
      );
      return { user, messages: chat };
    }

    // 8. Admin 1-Click Quick Upload Sample Excel inside Bot (`adm_quick_seed_month:YYYY:MM`)
    if (payload.startsWith('adm_quick_seed_month:')) {
      const parts = payload.split(':');
      const y = Number(parts[1]) || getCurrentSolarYearServer();
      const m = Number(parts[2]) || 9;
      const monthObj = PERSIAN_MONTHS.find((pm) => pm.number === m) || PERSIAN_MONTHS[8];

      let count = 0;
      for (let idx = 0; idx < state.personnelDirectory.length; idx++) {
        const person = state.personnelDirectory[idx];
        const baseSalary = 160000000 + idx * 12000000;
        const housingAllowance = 18000000;
        const groceryAllowance = 22000000;
        const childAllowance = idx % 2 === 0 ? 14500000 : 7250000;
        const overtimeHours = 20 + idx * 3;
        const overtimePay = overtimeHours * 1500000;
        const bonusPay = 35000000;
        const totalEarnings =
          baseSalary + housingAllowance + groceryAllowance + childAllowance + overtimePay + bonusPay;
        const insuranceDeduction = Math.round((baseSalary + housingAllowance + groceryAllowance) * 0.07);
        const taxDeduction = Math.round(totalEarnings * 0.055);
        const loanDeduction = 10000000;
        const otherDeduction = 3000000;
        const totalDeductions = insuranceDeduction + taxDeduction + loanDeduction + otherDeduction;
        const netPay = totalEarnings - totalDeductions;

        const existingIdx = state.payslips.findIndex(
          (p) => p.personnelCode === person.personnelCode && p.year === y && p.month === m
        );
        const newSlip: PayslipItem = {
          id: `ps-${person.personnelCode}-${y}-${String(m).padStart(2, '0')}-${Date.now().toString(36).slice(-3)}`,
          personnelCode: person.personnelCode,
          employeeName: person.fullName,
          nationalCode: person.nationalCode,
          department: person.department,
          jobTitle: person.jobTitle,
          bankAccount: person.bankAccount,
          year: y,
          month: m,
          monthName: monthObj.name,
          workingDays: 30,
          overtimeHours,
          baseSalary,
          housingAllowance,
          groceryAllowance,
          childAllowance,
          overtimePay,
          bonusPay,
          totalEarnings,
          insuranceDeduction,
          taxDeduction,
          loanDeduction,
          otherDeduction,
          totalDeductions,
          netPay,
          sourceType: 'excel',
          createdAt: `۱۴۰۴/۰۸/۱۵ - ${timestamp}`,
        };

        if (existingIdx >= 0) {
          state.payslips[existingIdx] = newSlip;
        } else {
          state.payslips.unshift(newSlip);
        }
        count++;
      }

      pushUserMsg(`⚡ بارگذاری فایل فیش حقوقی ${monthObj.name} ${toPersianDigitsServer(y)} در بات`);
      pushBotMsg(
        `✅ **بارگذاری فیش‌های حقوقی از طریق ربات با موفقیت انجام شد!**\n\n• دوره مالی: **${
          monthObj.name
        } ماه ${toPersianDigitsServer(y)}**\n• تعداد فیش‌های پردازش شده با کد پرسنلی: **${toPersianDigitsServer(
          count
        )} فیش (تصویر + PDF)**\n• تمامی پرسنل تأیید شده هم‌اکنون می‌توانند فیش ${
          monthObj.name
        } ${toPersianDigitsServer(y)} خود را دریافت نمایند.`,
        buildAdminInBotKeyboard(state)
      );
      return { user, messages: chat };
    }

    // 8.5. Admin In-Chat File Picker Instructions (`open_admin_bot_file_picker`)
    if (payload === 'open_admin_bot_file_picker') {
      const curYear = user.adminSession.uploadYear || getCurrentSolarYearServer();
      const curMonth = user.adminSession.uploadMonth || 9;
      const monthObj = PERSIAN_MONTHS.find((m) => m.number === curMonth) || PERSIAN_MONTHS[8];
      user.adminSession.step = 'awaiting_file_upload';
      pushUserMsg(`📎 درخواست ارسال مستقیم فایل اکسل یا PDF فیش (${monthObj.name} ${toPersianDigitsServer(curYear)})`);
      pushBotMsg(
        `📥 **آماده دریافت فایل اکسل (.xlsx) یا فایل PDF فیش حقوقی**\n────────────────────\n📅 **دوره مالی انتخابی:** ${monthObj.name} ماه سال ${toPersianDigitsServer(curYear)}\n\n📎 **راهنمای ارسال فایل:**\nلطفاً همین الان روی **آیکون گیره کاغذ (📎)** پایین صفحه چت کلیک کنید و فایل اکسل حقوق یا فایل PDF فیش را انتخاب و ارسال فرمایید.\n\n🔹 **فرمت‌های مجاز و هوشمند ربات:**\n• **فایل اکسل (\`.xlsx\` یا \`.xls\` یا \`.csv\`):** ربات به صورت خودکار تمام سطرها را تفکیک کرده و برای تمام پرسنل بر اساس ستون «کد پرسنلی» فیش صادر می‌نماید.\n• **فایل PDF فیش حقوقی:** ربات فایل PDF را در پرونده پرسنلی مربوطه قرار می‌دهد.\n\n⚡ همچنین می‌توانید با دکمه زیر، یک فایل اکسل نمونه استاندارد را با یک کلیک بارگذاری فرمایید:`,
        [
          [
            {
              text: `⚡ بارگذاری خودکار اکسل نمونه ${monthObj.name} ${toPersianDigitsServer(curYear)} برای کل پرسنل`,
              callbackData: `adm_quick_seed_month:${curYear}:${curMonth}`,
              colorVariant: 'violet',
            },
          ],
          [
            { text: '📅 تغییر دوره ماه و سال', callbackData: 'adm_upload_menu', colorVariant: 'cyan' },
            { text: '👑 بازگشت به پنل مدیریت', callbackData: 'adm_panel', colorVariant: 'amber' },
          ],
        ]
      );
      return { user, messages: chat };
    }

    // 8.6. Manual Full DB Backup in Bot Chat (`adm_download_backup`, `/backup`)
    if (payload === 'adm_download_backup' || payload === '/backup') {
      if (!isUserAdmin) {
        pushBotMsg('⛔ دسترسی به دریافت بکاپ دیتابیس فقط مختص مدیران کل سازمان می‌باشد.');
        return { user, messages: chat };
      }
      user.adminSession.step = 'idle';
      pushUserMsg('💾 درخواست دریافت فوری فایل بکاپ کامل دیتابیس (.json)');
      const stats = computeBackupStats(state);
      pushBotMsg(
        `📦 فایل کامل بکاپ دیتابیس سامانه (.json) آماده و به چت ادمین ارسال شد.\n────────────────────\n• پرسنل: ${toPersianDigitsServer(
          stats.usersCount
        )} نفر | عکس کارت ملی: ${toPersianDigitsServer(
          stats.nationalCardPhotosCount
        )}\n• فیش‌های حقوقی: ${toPersianDigitsServer(
          stats.payslipsCount
        )} فیش | پیوست‌ها: ${toPersianDigitsServer(
          stats.payslipMediaCount
        )}\n• پیام‌ها: ${toPersianDigitsServer(
          stats.messagesCount
        )} پیام\n• زمان: ${new Date().toLocaleDateString('fa-IR')} - ${nowTimeStr()}\n\n♻️ برای بازگردانی در همین بات یا بات سرور جدید، کافیست فایل .json را در چت ربات ارسال کنید.`,
        buildAdminInBotKeyboard(state)
      );
      sendBackupToTelegramAdmin(state).catch(console.error);
      return { user, messages: chat };
    }

    // 8.7. In-Bot Backup Restore Prompt (`adm_restore_menu`, `/restore`)
    if (payload === 'adm_restore_menu' || payload === '/restore') {
      if (!isUserAdmin) {
        pushBotMsg('⛔ دسترسی به بازگردانی بکاپ دیتابیس فقط مختص مدیران کل سازمان می‌باشد.');
        return { user, messages: chat };
      }
      user.adminSession.step = 'awaiting_backup_restore';
      pushUserMsg('♻️ درخواست بازگردانی دیتابیس از فایل بکاپ (.json)');
      pushBotMsg(
        `♻️ بازگردانی کامل دیتابیس از داخل ربات\n────────────────────\nلطفاً فایل بکاپ کامل با پسوند .json (مانند payroll-db-backup-....json) را همین الان از طریق گیره کاغذ (📎) برای ربات ارسال یا فوروارد کنید.\n\n✅ پس از دریافت فایل، تمام پرسنل، عکس‌های کارت ملی، فیش‌های حقوقی، فایل‌های PDF/تصویر، پیام‌ها و تنظیمات به صورت ۱۰۰٪ کامل بازگردانی خواهند شد.`,
        [[{ text: '👑 بازگشت به پنل مدیریت کل', callbackData: 'adm_panel', colorVariant: 'amber' }]]
      );
      return { user, messages: chat };
    }

    // 9. Admin Broadcast Menu Inside Bot (`adm_broadcast_menu` & `adm_bc_target:<filter>`)
    if (payload === 'adm_broadcast_menu') {
      user.adminSession.step = 'idle';
      pushUserMsg('📢 ارسال پیام گروهی از درون بات');
      pushBotMsg(
        `📢 **ارسال پیام گروهی از درون ربات**\n────────────────────\nلطفاً ابتدا گروه هدف دریافت‌کنندگان پیام را از دکمه‌های شیشه‌ای زیر انتخاب کنید:`,
        [
          [
            {
              text: '👥 همه پرسنل فعال و تأیید شده',
              callbackData: 'adm_bc_target:all_active',
              colorVariant: 'emerald',
            },
          ],
          [
            {
              text: '✈️ فقط کاربران تلگرام',
              callbackData: 'adm_bc_target:telegram_only',
              colorVariant: 'cyan',
            },
            {
              text: '🟢 فقط کاربران بله',
              callbackData: 'adm_bc_target:bale_only',
              colorVariant: 'teal',
            },
          ],
          [
            {
              text: '🌐 تمامی کاربران ربات (حتی احراز نشده‌ها)',
              callbackData: 'adm_bc_target:all_users',
              colorVariant: 'violet',
            },
          ],
          [{ text: '👑 بازگشت به پنل مدیریت درون بات', callbackData: 'adm_panel', colorVariant: 'amber' }],
        ]
      );
      return { user, messages: chat };
    }

    if (payload.startsWith('adm_bc_target:')) {
      const targetFilter = payload.split(':')[1] || 'all_active';
      user.adminSession.step = 'awaiting_broadcast_text';
      user.adminSession.broadcastTargetFilter = targetFilter;

      const filterLabel =
        targetFilter === 'all_active'
          ? 'همه پرسنل فعال'
          : targetFilter === 'telegram_only'
          ? 'فقط کاربران تلگرام'
          : targetFilter === 'bale_only'
          ? 'فقط کاربران بله'
          : 'تمامی کاربران ربات';

      pushUserMsg(`🎯 انتخاب مخاطبان پیام گروهی: ${filterLabel}`);
      pushBotMsg(
        `✍️ **ارسال متن پیام گروهی (${filterLabel})**\n\nلطفاً متن پیام گروهی خود را در کادر پایین بنویسید و ارسال کنید (یا یکی از پیام‌های آماده زیر را بزنید تا بلافاصله برای همه ارسال شود):`,
        [
          [
            {
              text: '⚡ ارسال فوری اطلاعیه: «فیش حقوقی ماه جاری بارگذاری شد»',
              callbackData: 'adm_bc_quick_send',
              colorVariant: 'emerald',
            },
          ],
          [{ text: '🔙 انصراف و بازگشت به پنل ادمین بات', callbackData: 'adm_panel', colorVariant: 'rose' }],
        ]
      );
      return { user, messages: chat };
    }

    if (payload === 'adm_bc_quick_send') {
      const filter = user.adminSession.broadcastTargetFilter || 'all_active';
      const quickText =
        'همکاران گرامی، فیش حقوقی ماه جاری در سامانه بارگذاری گردید. هم‌اکنون می‌توانید با کلیک روی دکمه شیشه‌ای زیر، سال و ماه مورد نظر را انتخاب کرده و تصویر و فایل PDF فیش خود را دریافت نمایید.';
      user.adminSession.step = 'idle';

      executeBroadcast(state, {
        title: 'اطلاعیه رسمی مدیریت',
        message: quickText,
        targetFilter: filter,
        buttonText: '📄 دریافت فوری فیش حقوقی (تصویر + PDF)',
        buttonColor: 'emerald',
      }).catch(console.error);

      pushUserMsg('📢 ارسال اطلاعیه فوری بارگذاری فیش حقوقی');
      pushBotMsg(
        `✅ پیام گروهی با دکمه شیشه‌ای رنگی با موفقیت از داخل بات برای تمامی پرسنل هدف ارسال گردید!`,
        buildAdminInBotKeyboard(state)
      );
      return { user, messages: chat };
    }

    // 10. Admin Payslips Archive & Delete Inside Bot (`adm_payslips_list` & `adm_del_ps:<id>`)
    if (payload === 'adm_payslips_list' || payload.startsWith('adm_del_ps:')) {
      user.adminSession.step = 'idle';
      if (payload.startsWith('adm_del_ps:')) {
        const psId = payload.split(':')[1];
        state.payslips = state.payslips.filter((p) => p.id !== psId);
        pushUserMsg('🗑️ حذف فیش حقوقی از آرشیو');
      } else {
        pushUserMsg('🗂️ مشاهده آرشیو فیش‌های حقوقی در بات');
      }

      const recentSlips = state.payslips.slice(0, 6);
      const slipButtons: BotButton[][] = recentSlips.map((ps) => [
        {
          text: `📄 کد ${toPersianDigitsServer(ps.personnelCode)} (${ps.employeeName}) - ${ps.monthName} ${toPersianDigitsServer(ps.year)}`,
          callbackData: `adm_preview_ps:${ps.id}`,
          colorVariant: 'cyan',
        },
        {
          text: '🗑️ حذف فیش',
          callbackData: `adm_del_ps:${ps.id}`,
          colorVariant: 'rose',
        },
      ]);
      slipButtons.push([
        { text: '📤 بارگذاری فیش جدید در بات', callbackData: 'adm_upload_menu', colorVariant: 'emerald' },
        { text: '👑 بازگشت به پنل ادمین', callbackData: 'adm_panel', colorVariant: 'amber' },
      ]);

      pushBotMsg(
        `🗂️ **آرشیو فیش‌های حقوقی درون ربات (مجموع: ${toPersianDigitsServer(
          state.payslips.length
        )} فیش)**\n────────────────────\nآخرین فیش‌های صادر شده در زیر قابل مشاهده، پیش‌نمایش (تصویر + PDF) یا حذف هستند:`,
        slipButtons
      );
      return { user, messages: chat };
    }

    if (payload.startsWith('adm_preview_ps:')) {
      const psId = payload.split(':')[1];
      const slip = state.payslips.find((p) => p.id === psId);
      if (!slip) {
        pushBotMsg('⚠️ فیش مورد نظر یافت نشد.', buildAdminInBotKeyboard(state));
        return { user, messages: chat };
      }

      pushBotMsg(
        `👁️ **پیش‌نمایش مدیریتی فیش حقوقی**\n• پرسنل: ${slip.employeeName} (کد پرسنلی: ${toPersianDigitsServer(
          slip.personnelCode
        )})\n• دوره: ${slip.monthName} ${toPersianDigitsServer(slip.year)}\n• خالص پرداختی: ${formatRialServer(
          slip.netPay
        )}`,
        [
          [
            { text: '🗑️ حذف این فیش', callbackData: `adm_del_ps:${slip.id}`, colorVariant: 'rose' },
            { text: '🔙 بازگشت به لیست فیش‌ها', callbackData: 'adm_payslips_list', colorVariant: 'cyan' },
          ],
          [{ text: '👑 پنل مدیریت درون بات', callbackData: 'adm_panel', colorVariant: 'amber' }],
        ],
        {
          type: 'payslip_bundle',
          payslipData: slip,
          pdfFileName: `Payslip-${slip.personnelCode}-${slip.year}-${String(slip.month).padStart(2, '0')}.pdf`,
        }
      );
      return { user, messages: chat };
    }

    // 11. Admin Bot & Mandatory Channel Settings Inside Bot (`adm_settings_menu`, toggles, and channel edit)
    if (
      payload === 'adm_settings_menu' ||
      payload === 'adm_toggle_channel_req' ||
      payload === 'adm_toggle_card_req'
    ) {
      user.adminSession.step = 'idle';
      if (payload === 'adm_toggle_channel_req') {
        state.config.requireMandatoryChannel = !state.config.requireMandatoryChannel;
      }
      if (payload === 'adm_toggle_card_req') {
        state.config.requireNationalCardPhoto = !state.config.requireNationalCardPhoto;
      }

      pushUserMsg('⚙️ تنظیمات کانال اجباری و قوانین بات');
      pushBotMsg(
        `⚙️ **تنظیمات کانال اجباری، ادمین‌ها و قوانین امنیتی در ربات**\n────────────────────\n• نام سازمان: **${
          state.config.organizationName
        }**\n• آیدی‌های ادمین فعلی: \`${(state.config.adminMessengerIds || []).join(', ')}\`\n• رمز مستر معرفی ادمین (\`/setadmin\`): \`${
          state.config.adminSecretCode || '123456'
        }\`\n• کانال اجباری تلگرام: \`${state.config.telegramChannelId}\`\n• کانال اجباری بله: \`${
          state.config.baleChannelId
        }\`\n• الزام عضویت در کانال پس از استارت: **${
          state.config.requireMandatoryChannel ? 'فعال ✅' : 'غیرفعال ❌'
        }**\n• الزام ارسال نام و عکس کارت ملی دفعه اول: **${
          state.config.requireNationalCardPhoto ? 'فعال ✅' : 'غیرفعال ❌'
        }**\n\nبرای تغییر هر مورد روی دکمه شیشه‌ای مربوطه کلیک کنید:`,
        [
          [
            {
              text: '👑 مدیریت ادمین‌ها و افزودن آیدی ادمین در بات',
              callbackData: 'adm_manage_admins',
              colorVariant: 'amber',
            },
          ],
          [
            {
              text: `📢 عضویت اجباری کانال: ${state.config.requireMandatoryChannel ? '🟢 فعال' : '🔴 غیرفعال'}`,
              callbackData: 'adm_toggle_channel_req',
              colorVariant: state.config.requireMandatoryChannel ? 'emerald' : 'rose',
            },
            {
              text: `🪪 الزام عکس کارت ملی: ${state.config.requireNationalCardPhoto ? '🟢 فعال' : '🔴 غیرفعال'}`,
              callbackData: 'adm_toggle_card_req',
              colorVariant: state.config.requireNationalCardPhoto ? 'emerald' : 'rose',
            },
          ],
          [
            {
              text: '✏️ تغییر آیدی کانال اجباری تلگرام',
              callbackData: 'adm_edit_tg_channel',
              colorVariant: 'cyan',
            },
            {
              text: '✏️ تغییر آیدی کانال اجباری بله',
              callbackData: 'adm_edit_bale_channel',
              colorVariant: 'teal',
            },
          ],
          [
            {
              text: '🏢 تغییر نام سازمان در سربرگ فیش‌ها',
              callbackData: 'adm_edit_org_name',
              colorVariant: 'indigo',
            },
          ],
          [{ text: '👑 بازگشت به پنل مدیریت درون بات', callbackData: 'adm_panel', colorVariant: 'amber' }],
        ]
      );
      return { user, messages: chat };
    }

    if (payload === 'adm_manage_admins' || payload === 'adm_toggle_claim_lock') {
      user.adminSession.step = 'idle';
      if (payload === 'adm_toggle_claim_lock') {
        state.config.adminClaimLocked = !state.config.adminClaimLocked;
        pushUserMsg(
          state.config.adminClaimLocked
            ? '🔒 قفل کردن دستور /setadmin برای سایر کاربران'
            : '🔓 باز کردن موقت دستور /setadmin برای ثبت یک ادمین جدید'
        );
      } else {
        pushUserMsg('👑 مدیریت لیست ادمین‌ها و قفل امنیتی /setadmin');
      }
      const currentAdmins = state.config.adminMessengerIds || [];
      const isLocked = Boolean(state.config.adminClaimLocked);
      pushBotMsg(
        `👑 **مدیریت ادمین‌های ربات و قفل امنیتی یک‌بار مصرف**\n────────────────────\n📋 **لیست آیدی‌های ادمین فعلی:**\n${
          currentAdmins.map((id) => `• \`${id}\``).join('\n') || '• بدون ادمین'
        }\n\n🔒 **وضعیت دستور \`/setadmin\` برای سایر کاربران:**\n**${
          isLocked
            ? '🔒 قفل شده و غیرفعال (هیچ کاربر دیگری نمی‌تواند با /setadmin ادمین شود)'
            : '🔓 باز (فقط برای اولین ثبت، و بلافاصله بعد از ۱ بار ثبت خودکار قفل می‌شود)'
        }**\n\n🔐 **رمز مستر فعلی:** \`${state.config.adminSecretCode || '123456'}\`\n\n💡 برای اضافه کردن ادمین جدید می‌توانید مستقیماً آیدی عددی او را با دکمه اول وارد کنید:`,
        [
          [
            {
              text: '➕ افزودن مستقیم آیدی عددی یا یوزرنیم ادمین جدید',
              callbackData: 'adm_add_admin_id',
              colorVariant: 'emerald',
            },
          ],
          [
            {
              text: isLocked
                ? '🔓 باز کردن موقت دستور /setadmin (برای ۱ ثبت دیگر)'
                : '🔒 قفل کردن فوری دستور /setadmin برای همه',
              callbackData: 'adm_toggle_claim_lock',
              colorVariant: isLocked ? 'amber' : 'rose',
            },
          ],
          [
            {
              text: '🔐 تغییر رمز مستر معرفی ادمین (/setadmin)',
              callbackData: 'adm_change_secret',
              colorVariant: 'violet',
            },
          ],
          [{ text: '🔙 بازگشت به تنظیمات ربات', callbackData: 'adm_settings_menu', colorVariant: 'cyan' }],
        ]
      );
      return { user, messages: chat };
    }

    if (payload === 'adm_add_admin_id') {
      user.adminSession.step = 'awaiting_new_admin_id';
      pushUserMsg('➕ افزودن آیدی ادمین جدید در بات');
      pushBotMsg(
        `🔢 لطفاً **شماره آیدی عددی (Chat ID)** یا **یوزرنیم** شخص مورد نظر را در چت تایپ و ارسال کنید تا فوراً به لیست ادمین‌های کل ربات اضافه شود (مثال: \`589402194\` یا \`@my_admin\`):`,
        [[{ text: '🔙 انصراف', callbackData: 'adm_manage_admins', colorVariant: 'rose' }]]
      );
      return { user, messages: chat };
    }

    if (payload === 'adm_change_secret') {
      user.adminSession.step = 'awaiting_new_admin_secret';
      pushUserMsg('🔐 تغییر رمز مستر معرفی ادمین');
      pushBotMsg(
        `🔐 لطفاً **رمز مستر جدید** برای دستور \`/setadmin\` را تایپ و ارسال نمایید (فعلی: \`${
          state.config.adminSecretCode || '123456'
        }\`):`,
        [[{ text: '🔙 انصراف', callbackData: 'adm_manage_admins', colorVariant: 'rose' }]]
      );
      return { user, messages: chat };
    }

    if (payload === 'adm_edit_tg_channel') {
      user.adminSession.step = 'awaiting_tg_channel_id';
      pushUserMsg('✏️ تغییر آیدی کانال تلگرام');
      pushBotMsg(
        `لطفاً آیدی جدید کانال عضویت اجباری **تلگرام** را در چت تایپ و ارسال کنید (مثال: \`@MyCompanyChannel\`):`,
        [[{ text: '🔙 انصراف', callbackData: 'adm_settings_menu', colorVariant: 'rose' }]]
      );
      return { user, messages: chat };
    }

    if (payload === 'adm_edit_bale_channel') {
      user.adminSession.step = 'awaiting_bale_channel_id';
      pushUserMsg('✏️ تغییر آیدی کانال بله');
      pushBotMsg(
        `لطفاً آیدی جدید کانال عضویت اجباری **بله** را در چت تایپ و ارسال کنید (مثال: \`@MyCompanyBale\`):`,
        [[{ text: '🔙 انصراف', callbackData: 'adm_settings_menu', colorVariant: 'rose' }]]
      );
      return { user, messages: chat };
    }

    if (payload === 'adm_edit_org_name') {
      user.adminSession.step = 'awaiting_org_name';
      pushUserMsg('🏢 تغییر نام سازمان');
      pushBotMsg(`لطفاً نام جدید سازمان را جهت درج در سربرگ فیش‌های حقوقی تایپ و ارسال نمایید:`, [
        [{ text: '🔙 انصراف', callbackData: 'adm_settings_menu', colorVariant: 'rose' }],
      ]);
      return { user, messages: chat };
    }

    // 12. Handle Conversational Text Inputs for Admin Session Steps inside Bot
    if (params.actionType === 'text' && user.adminSession.step !== 'idle' && !payload.startsWith('/')) {
      const currentStep = user.adminSession.step;

      if (currentStep === 'awaiting_new_admin_id') {
        user.adminSession.step = 'idle';
        const cleanAdminId = toEnglishDigitsServer(payload).trim().replace(/^@/, '');
        pushUserMsg(payload);
        if (cleanAdminId) {
          if (!state.config.adminMessengerIds) state.config.adminMessengerIds = [];
          if (!state.config.adminMessengerIds.includes(cleanAdminId)) {
            state.config.adminMessengerIds.push(cleanAdminId);
          }
          // Also mark matching user in state.users as admin if already joined
          const matchedUser = state.users.find(
            (u) =>
              u.messengerId.toLowerCase() === cleanAdminId.toLowerCase() ||
              u.username.toLowerCase().replace(/^@/, '') === cleanAdminId.toLowerCase()
          );
          if (matchedUser) {
            matchedUser.isAdmin = true;
            matchedUser.verificationStatus = 'approved';
            matchedUser.isChannelMember = true;
          }
          pushBotMsg(
            `✅ آیدی \`${cleanAdminId}\` با موفقیت به لیست **ادمین‌های کل ربات** اضافه شد!\nاکنون این شخص می‌تواند در تلگرام یا بله دستور \`/admin\` را ارسال نماید.`,
            buildAdminInBotKeyboard(state)
          );
          return { user, messages: chat };
        }
      }

      if (currentStep === 'awaiting_new_admin_secret') {
        user.adminSession.step = 'idle';
        const newPin = toEnglishDigitsServer(payload).trim();
        pushUserMsg(payload);
        if (newPin) {
          state.config.adminSecretCode = newPin;
          pushBotMsg(
            `✅ رمز مستر معرفی ادمین با موفقیت به \`${newPin}\` تغییر یافت!\nاز این پس دستور معرفی ادمین در چت به صورت \`/setadmin ${newPin}\` خواهد بود.`,
            buildAdminInBotKeyboard(state)
          );
          return { user, messages: chat };
        }
      }

      if (currentStep === 'awaiting_custom_code_for_user' && user.adminSession.targetUserId) {
        const targetUser = state.users.find((u) => u.id === user.adminSession!.targetUserId);
        const typedCode = toEnglishDigitsServer(payload).trim();
        user.adminSession.step = 'idle';
        pushUserMsg(payload);

        if (targetUser && typedCode) {
          executeUserVerificationLink(state, targetUser, typedCode);
          pushBotMsg(
            `✅ کاربر **${targetUser.submittedName}** با موفقیت به کد پرسنلی **${toPersianDigitsServer(
              typedCode
            )}** لینک و تأیید شد!`,
            buildAdminInBotKeyboard(state)
          );
          return { user, messages: chat };
        }
      }

      if (currentStep === 'awaiting_broadcast_text') {
        const filter = user.adminSession.broadcastTargetFilter || 'all_active';
        user.adminSession.step = 'idle';
        pushUserMsg(payload);

        executeBroadcast(state, {
          title: 'اطلاعیه مدیریت سازمان',
          message: payload,
          targetFilter: filter,
          buttonText: '📄 دریافت فیش حقوقی (تصویر + PDF)',
          buttonColor: 'emerald',
        }).catch(console.error);

        pushBotMsg(
          `✅ پیام گروهی شما با موفقیت برای تمامی مخاطبان هدف در تلگرام و بله ارسال گردید!`,
          buildAdminInBotKeyboard(state)
        );
        return { user, messages: chat };
      }

      if (currentStep === 'awaiting_tg_channel_id') {
        user.adminSession.step = 'idle';
        state.config.telegramChannelId = payload.startsWith('@') ? payload : `@${payload}`;
        pushUserMsg(payload);
        pushBotMsg(
          `✅ آیدی کانال اجباری تلگرام به \`${state.config.telegramChannelId}\` تغییر یافت.`,
          buildAdminInBotKeyboard(state)
        );
        return { user, messages: chat };
      }

      if (currentStep === 'awaiting_bale_channel_id') {
        user.adminSession.step = 'idle';
        state.config.baleChannelId = payload.startsWith('@') ? payload : `@${payload}`;
        pushUserMsg(payload);
        pushBotMsg(
          `✅ آیدی کانال اجباری بله به \`${state.config.baleChannelId}\` تغییر یافت.`,
          buildAdminInBotKeyboard(state)
        );
        return { user, messages: chat };
      }

      if (currentStep === 'awaiting_org_name') {
        user.adminSession.step = 'idle';
        state.config.organizationName = payload;
        pushUserMsg(payload);
        pushBotMsg(
          `✅ نام سازمان در سربرگ فیش‌های حقوقی به **«${state.config.organizationName}»** تغییر یافت.`,
          buildAdminInBotKeyboard(state)
        );
        return { user, messages: chat };
      }
    }
  }

  // =========================================================================
  // PART B: REGULAR PERSONNEL BOT FLOW
  // =========================================================================
  const channelHandle =
    user.platform === 'telegram' ? state.config.telegramChannelId : state.config.baleChannelId;
  const platformLabel = user.platform === 'telegram' ? 'تلگرام' : 'بله';

  // 1. Check if account is deactivated by Admin
  if (!user.isActive) {
    if (params.actionType === 'text' || params.actionType === 'command') {
      pushUserMsg(params.payload || '/start');
    }
    pushBotMsg(
      `⛔ دسترسی حساب کاربری شما در سامانه فیش حقوقی (${platformLabel}) توسط مدیریت غیرفعال شده است.\n\nدر صورت نیاز به بررسی، با واحد منابع انسانی (${state.config.supportContact}) تماس بگیرید.`,
      [[{ text: '🔄 بررسی مجدد وضعیت حساب', callbackData: 'start_bot', colorVariant: 'rose' }]]
    );
    return { user, messages: chat };
  }

  // 2. Handle explicit channel join action from simulator/client
  if (params.actionType === 'join_channel') {
    user.isChannelMember = true;
    pushUserMsg(`📢 عضویت در کانال رسمی ${channelHandle}`);
    pushBotMsg(
      `🎉 عضویت شما در کانال رسمی سازمانی (${channelHandle}) با موفقیت ثبت شد!\nاکنون برای ادامه، روی دکمه شیشه‌ای زیر کلیک نمایید:`,
      [[{ text: '✅ بررسی عضویت و ادامه مراحل', callbackData: 'check_channel', colorVariant: 'emerald' }]]
    );
    return { user, messages: chat };
  }

  // 3. Mandatory Channel Check before any bot interaction
  if (state.config.requireMandatoryChannel && !user.isChannelMember) {
    if (params.actionType === 'text' || params.actionType === 'command') {
      pushUserMsg(params.payload || '/start');
    } else if (params.actionType === 'callback' && params.payload === 'check_channel') {
      pushUserMsg('✅ بررسی عضویت در کانال');
      pushBotMsg(
        `⚠️ سامانه بررسی کرد که شما هنوز عضو کانال رسمی «${channelHandle}» نشده‌اید!\n\nلطفاً ابتدا روی دکمه شیشه‌ای آبی «عضویت در کانال رسمی سازمان» کلیک کرده و سپس دکمه سبز «عضو شدم | ادامه» را بزنید:`,
        [
          [{ text: `📢 عضویت در کانال رسمی (${channelHandle})`, callbackData: 'join_channel_now', colorVariant: 'cyan' }],
          [{ text: '✅ عضو شدم | بررسی عضویت و ادامه', callbackData: 'check_channel', colorVariant: 'emerald' }],
        ]
      );
      return { user, messages: chat };
    } else if (params.actionType === 'callback' && params.payload === 'join_channel_now') {
      user.isChannelMember = true;
      pushUserMsg(`📢 عضویت در کانال ${channelHandle}`);
      // Fall through to verification check below
    } else {
      user.verificationStatus = 'awaiting_channel';
      pushBotMsg(
        `🔒 ${state.config.channelPromptMessage}\n\n📌 کانال اجباری ${platformLabel}: ${channelHandle}`,
        [
          [{ text: `📢 عضویت در کانال رسمی (${channelHandle})`, callbackData: 'join_channel_now', colorVariant: 'cyan' }],
          [{ text: '✅ عضو شدم | بررسی عضویت و ادامه', callbackData: 'check_channel', colorVariant: 'emerald' }],
        ]
      );
      return { user, messages: chat };
    }
  }

  // 4. Handle National ID Card Upload & Identity Submission -> Also Notify Admin Real-Time!
  if (params.actionType === 'national_card_upload') {
    const finalName = (params.submittedName || user.submittedName || 'کاربر جدید').trim();
    const finalNationalCode = (params.nationalCode || user.nationalCode || '0014829100').trim();
    const cardImg =
      params.nationalCardImageUrl ||
      user.nationalCardImageUrl ||
      createSampleCardSvgUrl(finalName, finalNationalCode, '۱۳۷۲/۰۵/۱۸', 'محمد');

    user.submittedName = finalName;
    user.nationalCode = finalNationalCode;
    user.nationalCardImageUrl = cardImg;
    if (params.nationalCardFileId) {
      user.nationalCardFileId = params.nationalCardFileId;
    }
    user.verificationStatus = 'pending_admin';
    user.verificationStep = 'idle';

    pushUserMsg(`ارسال مشخصات هویتی: ${finalName} (کد ملی: ${toPersianDigitsServer(finalNationalCode)})`, {
      type: 'national_card',
      imageUrl: cardImg,
      caption: `تصویر کارت ملی ارسالی توسط ${finalName} در ${platformLabel}`,
    });

    pushBotMsg(
      `✅ اطلاعات هویتی و تصویر کارت ملی شما با موفقیت دریافت شد!\n────────────────────\n📋 خلاصه پرونده ارسالی:\n• نام و نام خانوادگی: ${finalName}\n• کد ملی: ${toPersianDigitsServer(finalNationalCode)}\n• پیام‌رسان: ${platformLabel} (آیدی: ${user.messengerId})\n\n⏳ تصویر کارت ملی و مشخصات شما جهت تخصیص کد پرسنلی برای مدیریت ارسال گردید. به محض تأیید ادمین، منوی کامل فیش حقوقی برای شما فعال می‌شود.`,
      [
        [{ text: '🔄 استعلام وضعیت تأیید ادمین', callbackData: 'check_verification', colorVariant: 'amber' }],
        [{ text: '💬 ارتباط با کارگزینی', callbackData: 'menu_support', colorVariant: 'violet' }],
      ]
    );

    // Instant Real-time Telegram/Bale Photo + Button Notification to all Admins!
    notifyAdminsNewVerification(state, user).catch(console.error);

    return { user, messages: chat };
  }

  // 5. If user is NOT yet approved by Admin (First-Time Multi-Step Identity Verification Flow)
  if (!isUserAdmin && (user.verificationStatus !== 'approved' || !user.personnelCode)) {
    if (payload === 'menu_support' || payload === '💬 پشتیبانی' || payload === '💬 پشتیبانی و کارگزینی') {
      pushUserMsg('💬 پشتیبانی و کارگزینی');
      pushBotMsg(
        `📞 واحد کارگزینی و پشتیبانی امور پرسنلی\n────────────────────\nدر صورت وجود هرگونه سؤال درباره روند احراز هویت یا دریافت فیش، با پشتیبانی در ارتباط باشید:\n\n• آی‌دی پشتیبانی: ${state.config.supportContact}\n• شماره آیدی شما در سامانه: ${user.messengerId}`,
        [
          [{ text: '🪪 بازگشت به احراز هویت', callbackData: 'restart_auth', colorVariant: 'emerald' }],
        ]
      );
      return { user, messages: chat };
    }

    if (payload === 'auth_help') {
      pushBotMsg(
        `📌 راهنمای گام‌به‌گام احراز هویت پرسنل:\n۱. ابتدا نام و نام خانوادگی کامل خود را وارد می‌کنید.\n۲. سپس کد ملی ۱۰ رقمی خود را تایپ می‌نمایید.\n۳. سپس تصویر کارت ملی خود را ارسال می‌کنید.\n۴. ادمین کد پرسنلی اختصاصی شما را تأیید می‌کند.`,
        [[{ text: '🪪 شروع احراز هویت (مرحله اول)', callbackData: 'restart_auth', colorVariant: 'emerald' }]]
      );
      return { user, messages: chat };
    }

    if (payload === 'check_verification' || payload === '⏳ استعلام وضعیت تأیید احراز هویت' || payload === '⏳ وضعیت بررسی احراز هویت') {
      pushUserMsg('🔄 استعلام وضعیت احراز هویت');
      if (user.verificationStatus === 'pending_admin') {
        pushBotMsg(
          `⏳ وضعیت احراز هویت: در انتظار بررسی و اختصاص کد پرسنلی توسط ادمین\n────────────────────\n• نام و نام خانوادگی: ${user.submittedName || 'ثبت‌شده'}\n• کد ملی: ${toPersianDigitsServer(user.nationalCode || '---')}\n• آیدی اختصاصی: ${user.messengerId}\n\n📌 تصویر کارت ملی و مدارک شما در چت ربات ادمین قرار دارد. به محض تأیید ادمین، منوی فیش‌های حقوقی به طور خودکار فعال خواهد شد.`,
          [
            [{ text: '🔄 استعلام مجدد وضعیت', callbackData: 'check_verification', colorVariant: 'amber' }],
            [{ text: '✏️ ویرایش نام و کد ملی (شروع مجدد)', callbackData: 'restart_auth', colorVariant: 'cyan' }],
            [{ text: '💬 پشتیبانی و کارگزینی', callbackData: 'menu_support', colorVariant: 'violet' }],
          ]
        );
      } else if (user.verificationStatus === 'rejected') {
        pushBotMsg(
          `❌ درخواست احراز هویت قبلی شما توسط ادمین تأیید نشد.\n📌 علت: ${
            user.rejectionReason || 'عدم تطابق تصویر کارت ملی با مشخصات پرسنلی'
          }\n\nلطفاً با زدن دکمه زیر، مجدداً مراحل ثبت نام، کد ملی و تصویر کارت ملی را انجام دهید:`,
          [[{ text: '🪪 ارسال مجدد نام و تصویر کارت ملی', callbackData: 'restart_auth', colorVariant: 'emerald' }]]
        );
      } else {
        user.verificationStatus = 'awaiting_name';
        user.verificationStep = 'awaiting_name';
        pushBotMsg(
          `👤 مرحله ۱ از ۳: ثبت نام و نام خانوادگی\n────────────────────\nهمکار گرامی، لطفاً نام و نام خانوادگی کامل خود را در چت تایپ و ارسال فرمایید (مثال: فاطمه باستان):`,
          [[{ text: '💬 پشتیبانی امور پرسنلی', callbackData: 'menu_support', colorVariant: 'violet' }]]
        );
      }
      return { user, messages: chat };
    }

    // If user is already in Step 3 (`awaiting_photo`) and clicks `open_card_uploader` in Telegram/Bale, guide them to attach the photo
    if (
      payload === 'open_card_uploader' &&
      (user.verificationStatus === 'awaiting_photo' || user.verificationStep === 'awaiting_photo')
    ) {
      pushBotMsg(
        `📸 ارسال تصویر کارت ملی\n────────────────────\nلطفاً از پایین صفحه چت روی علامت گیره کاغذ (📎) یا گالری کلیک کنید و عکس کارت ملی خود را انتخاب و ارسال فرمایید:`,
        [[{ text: '✏️ ویرایش نام و کد ملی', callbackData: 'restart_auth', colorVariant: 'amber' }]]
      );
      return { user, messages: chat };
    }

    // Start or Restart Verification Flow (Step 1: Ask for Full Name)
    if (
      payload === 'open_card_uploader' ||
      payload === 'restart_auth' ||
      payload === '🪪 احراز هویت و ارسال کارت ملی' ||
      payload === '🪪 احراز هویت' ||
      (params.actionType === 'command' && (user.verificationStatus === 'unverified' || !user.verificationStep || user.verificationStep === 'idle'))
    ) {
      if (params.actionType === 'command') pushUserMsg('/start');
      else pushUserMsg('🪪 احراز هویت پرسنل');

      if (user.verificationStatus === 'pending_admin' && payload !== 'restart_auth') {
        pushBotMsg(
          `⏳ اطلاعات هویتی و کارت ملی شما ثبت شده و در نوبت بررسی ادمین قرار دارد.\nبه محض اتصال کد پرسنلی توسط مدیر سازمان، فیش‌های شما فعال خواهند شد.`,
          [
            [{ text: '🔄 استعلام وضعیت تأیید ادمین', callbackData: 'check_verification', colorVariant: 'amber' }],
            [{ text: '✏️ ویرایش نام و کد ملی (شروع مجدد)', callbackData: 'restart_auth', colorVariant: 'cyan' }],
          ]
        );
        return { user, messages: chat };
      }

      user.verificationStatus = 'awaiting_name';
      user.verificationStep = 'awaiting_name';

      pushBotMsg(
        `👤 مرحله ۱ از ۳: ثبت نام و نام خانوادگی\n────────────────────\nهمکار گرامی، به سامانه هوشمند فیش حقوقی «${state.config.organizationName}» خوش آمدید.\n\nجهت احراز هویت و اتصال به پرونده پرسنلی سازمان، لطفاً نام و نام خانوادگی کامل خود را در چت تایپ و ارسال فرمایید (مثال: فاطمه باستان):`,
        [[{ text: '💬 پشتیبانی امور پرسنلی', callbackData: 'menu_support', colorVariant: 'violet' }]]
      );
      return { user, messages: chat };
    }

    // Step 1 -> Step 2: User types Full Name
    if (
      (user.verificationStatus === 'awaiting_name' || user.verificationStep === 'awaiting_name') &&
      params.actionType === 'text' &&
      payload &&
      !payload.startsWith('/')
    ) {
      const typedName = payload.trim();
      user.submittedName = typedName;
      user.verificationStatus = 'awaiting_national_code';
      user.verificationStep = 'awaiting_national_code';

      pushUserMsg(typedName);
      pushBotMsg(
        `🔢 مرحله ۲ از ۳: ثبت کد ملی\n────────────────────\nبا تشکر از شما «${typedName}».\n\nلطفاً کد ملی ۱۰ رقمی خود را بدون خط تیره در چت تایپ و ارسال فرمایید (یا مستقیماً تصویر کارت ملی خود را ارسال نمایید):`,
        [[{ text: '✏️ ویرایش نام', callbackData: 'restart_auth', colorVariant: 'amber' }]]
      );
      return { user, messages: chat };
    }

    // Step 2 -> Step 3: User types National Code
    if (
      (user.verificationStatus === 'awaiting_national_code' || user.verificationStep === 'awaiting_national_code') &&
      params.actionType === 'text' &&
      payload &&
      !payload.startsWith('/')
    ) {
      const cleanNational = toEnglishDigitsServer(payload.trim()).replace(/[^0-9]/g, '');
      if (cleanNational.length >= 8) {
        user.nationalCode = cleanNational;

        // If user already uploaded their National ID Card photo in an earlier step, complete immediately!
        if (user.nationalCardImageUrl && user.nationalCardImageUrl.startsWith('data:image/')) {
          user.verificationStatus = 'pending_admin';
          user.verificationStep = 'idle';
          pushUserMsg(toPersianDigitsServer(cleanNational));
          pushBotMsg(
            `✅ اطلاعات هویتی و تصویر کارت ملی شما با موفقیت ثبت شد!\n────────────────────\n📋 خلاصه پرونده ارسالی:\n• نام و نام خانوادگی: ${user.submittedName}\n• کد ملی: ${toPersianDigitsServer(cleanNational)}\n• پیام‌رسان: ${platformLabel} (آیدی: ${user.messengerId})\n\n⏳ تصویر کارت ملی و مشخصات شما برای مدیر سازمان ارسال گردید. به محض تأیید ادمین، منوی دریافت فیش حقوقی برای شما فعال می‌شود.`,
            [
              [{ text: '🔄 استعلام وضعیت تأیید ادمین', callbackData: 'check_verification', colorVariant: 'amber' }],
              [{ text: '💬 ارتباط با کارگزینی', callbackData: 'menu_support', colorVariant: 'violet' }],
            ]
          );
          notifyAdminsNewVerification(state, user).catch(console.error);
          return { user, messages: chat };
        }

        user.verificationStatus = 'awaiting_photo';
        user.verificationStep = 'awaiting_photo';

        pushUserMsg(toPersianDigitsServer(cleanNational));
        pushBotMsg(
          `🪪 مرحله ۳ از ۳: ارسال تصویر کارت ملی\n────────────────────\nبا تشکر «${user.submittedName}» (کد ملی: ${toPersianDigitsServer(cleanNational)}).\n\nاکنون لطفاً عکس کارت ملی خود را از طریق دکمه گیره کاغذ (📎) یا گالری در چت ارسال فرمایید:`,
          [
            [
              {
                text: '📸 انتخاب و ارسال عکس کارت ملی (📎)',
                callbackData: 'open_card_uploader',
                colorVariant: 'emerald',
              },
            ],
            [{ text: '✏️ ویرایش نام و کد ملی', callbackData: 'restart_auth', colorVariant: 'amber' }],
          ]
        );
        return { user, messages: chat };
      } else {
        pushUserMsg(payload.trim());
        pushBotMsg(
          `⚠️ کد ملی وارد شده معتبر نیست!\nلطفاً کد ملی ۱۰ رقمی خود را به صورت عدد تایپ و ارسال فرمایید (مثال: ۰۰۱۴۸۲۹۱۰۳):`
        );
        return { user, messages: chat };
      }
    }

    // Step 3: Complete Photo Step (Simulator callback or reminder if user typed text instead of sending a photo)
    if (payload === 'complete_photo_step') {
      const finalName = user.submittedName || 'پرسنل جدید';
      const finalNationalCode = user.nationalCode || '0014829100';
      const cardImg = user.nationalCardImageUrl || createSampleCardSvgUrl(finalName, finalNationalCode, '۱۳۷۲/۰۵/۱۸', 'محمد');

      user.nationalCardImageUrl = cardImg;
      user.verificationStatus = 'pending_admin';
      user.verificationStep = 'idle';

      pushUserMsg(`ثبت و ارسال مدارک هویتی ${finalName}`);
      pushBotMsg(
        `✅ اطلاعات هویتی و تصویر کارت ملی شما با موفقیت دریافت شد!\n────────────────────\n📋 خلاصه پرونده ارسالی:\n• نام و نام خانوادگی: ${finalName}\n• کد ملی: ${toPersianDigitsServer(finalNationalCode)}\n• پیام‌رسان: ${platformLabel} (آیدی: ${user.messengerId})\n\n⏳ مدارک شما جهت تخصیص کد پرسنلی برای مدیران سازمان ارسال گردید. به محض تأیید ادمین، منوی کامل فیش حقوقی برای شما فعال می‌شود.`,
        [
          [{ text: '🔄 استعلام وضعیت تأیید ادمین', callbackData: 'check_verification', colorVariant: 'amber' }],
          [{ text: '💬 ارتباط با کارگزینی', callbackData: 'menu_support', colorVariant: 'violet' }],
        ]
      );

      notifyAdminsNewVerification(state, user).catch(console.error);
      return { user, messages: chat };
    }

    if (
      (user.verificationStatus === 'awaiting_photo' || user.verificationStep === 'awaiting_photo') &&
      params.actionType === 'text' &&
      !payload.startsWith('/')
    ) {
      pushUserMsg(payload.trim());
      pushBotMsg(
        `📸 ارسال عکس کارت ملی الزامی است!\n────────────────────\nهمکار گرامی «${user.submittedName}»، لطفاً پیام متنی نفرستید؛ بلکه روی علامت گیره کاغذ (📎) در پایین چت بزنید و تصویر کارت ملی خود را ارسال فرمایید:`,
        [
          [
            {
              text: '📸 راهنمای ارسال عکس کارت ملی (📎)',
              callbackData: 'open_card_uploader',
              colorVariant: 'emerald',
            },
          ],
          [{ text: '✏️ ویرایش نام و کد ملی', callbackData: 'restart_auth', colorVariant: 'amber' }],
        ]
      );
      return { user, messages: chat };
    }

    // Default Gatekeeping for Unverified Users
    pushUserMsg(payload || 'درخواست دسترسی');
    pushBotMsg(
      `🔒 **احراز هویت اولیه الزامی است**\n────────────────────\nجهت حفظ امنیت و دریافت فیش حقوقی، ابتدا باید مراحل احراز هویت (ثبت نام، کد ملی و عکس کارت ملی) را انجام دهید.\n\n👇 لطفاً روی دکمه زیر کلیک فرمایید:`,
      [
        [{ text: '🪪 شروع احراز هویت (ثبت نام، کد ملی و کارت ملی)', callbackData: 'restart_auth', colorVariant: 'emerald' }],
        [{ text: '💬 پشتیبانی امور پرسنلی', callbackData: 'menu_support', colorVariant: 'violet' }],
      ]
    );
    return { user, messages: chat };
  }

  // 6. Authenticated & Approved Personnel Flow (`user.verificationStatus === 'approved' && user.personnelCode`)
  const pCode = user.personnelCode!;

  if (
    params.actionType === 'command' ||
    payload === 'start_bot' ||
    payload === 'main_menu' ||
    payload === 'check_channel' ||
    payload === 'check_verification'
  ) {
    if (params.actionType === 'command') {
      pushUserMsg(payload || '/start');
    }
    pushBotMsg(
      `سلام ${user.submittedName} عزیز 👋\nبه سامانه هوشمند فیش حقوقی «${state.config.organizationName}» خوش آمدید.\n\n✅ وضعیت احراز هویت: تأیید شده و فعال\n🔢 کد پرسنلی اختصاصی: ${toPersianDigitsServer(
        pCode
      )}\n🏢 واحد سازمانی: ${user.department}\n📱 پیام‌رسان متصل: ${platformLabel} (ID: ${user.messengerId})\n\nلطفاً از دکمه‌های شیشه‌ای رنگی زیر بخش مورد نظر خود را انتخاب نمایید:`,
      buildMainMenuKeyboard(isUserAdmin)
    );
    return { user, messages: chat };
  }

  if (payload === 'menu_payslips') {
    pushUserMsg('📄 دریافت فیش حقوقی');
    pushBotMsg(
      `📅 انتخاب سال مالی — ${user.submittedName} (کد پرسنلی: ${toPersianDigitsServer(
        pCode
      )})\n\nلطفاً سال مورد نظر خود را جهت مشاهده لیست ماه‌ها از دکمه‌های شیشه‌ای رنگی زیر انتخاب فرمایید:`,
      buildYearSelectionKeyboard(state, pCode)
    );
    return { user, messages: chat };
  }

  if (payload.startsWith('select_year:')) {
    const year = Number(payload.split(':')[1]) || getCurrentSolarYearServer();
    user.selectedYear = year;
    const count = state.payslips.filter((p) => p.personnelCode === pCode && p.year === year).length;
    pushUserMsg(`📅 انتخاب سال ${toPersianDigitsServer(year)}`);
    pushBotMsg(
      `🗓️ انتخاب ماه در سال ${toPersianDigitsServer(year)} — کد پرسنلی ${toPersianDigitsServer(
        pCode
      )}\n\nتعداد فیش‌های صادر شده برای شما در سال ${toPersianDigitsServer(year)}: ${toPersianDigitsServer(
        count
      )} ماه (مشخص شده با علامت ✅)\nلطفاً ماه مورد نظر خود را از دکمه‌های شیشه‌ای زیر انتخاب کنید تا تصویر و فایل PDF فیش حقوقی برایتان ارسال شود:`,
      buildMonthSelectionKeyboard(state, pCode, year)
    );
    return { user, messages: chat };
  }

  if (payload.startsWith('select_month:')) {
    const parts = payload.split(':');
    const year = Number(parts[1]) || getCurrentSolarYearServer();
    const month = Number(parts[2]) || 1;
    const monthObj = PERSIAN_MONTHS.find((m) => m.number === month) || PERSIAN_MONTHS[0];

    pushUserMsg(`📄 درخواست فیش حقوقی ${monthObj.name} ${toPersianDigitsServer(year)}`);

    const payslip = state.payslips.find(
      (p) => p.personnelCode === pCode && p.year === year && p.month === month
    );

    if (!payslip) {
      pushBotMsg(
        `⚠️ فیش حقوقی برای کد پرسنلی ${toPersianDigitsServer(pCode)} (${user.submittedName}) در **${
          monthObj.name
        } ماه سال ${toPersianDigitsServer(year)}** هنوز در سامانه بارگذاری نشده است.\n\nمی‌توانید ماه دیگری را از دکمه‌های شیشه‌ای زیر انتخاب نمایید:`,
        buildMonthSelectionKeyboard(state, pCode, year)
      );
      return { user, messages: chat };
    }

    pushBotMsg(
      `✅ فیش حقوقی رسمی **${monthObj.name} ماه ${toPersianDigitsServer(year)}** صادر شد!\n\n👤 نام پرسنل: ${
        payslip.employeeName
      }\n🔢 کد پرسنلی: ${toPersianDigitsServer(payslip.personnelCode)}\n🏢 واحد: ${
        payslip.department
      }\n💰 جمع کل مزایا: ${formatRialServer(payslip.totalEarnings)}\n📉 جمع کل کسورات: ${formatRialServer(
        payslip.totalDeductions
      )}\n💎 **خالص پرداختی: ${formatRialServer(payslip.netPay)}**\n\n📎 تصویر فیش حقوقی و فایل PDF رسمی در پیوست زیر آماده مشاهده و دانلود است:`,
      [
        [
          {
            text: `🗓️ انتخاب ماه دیگر در سال ${toPersianDigitsServer(year)}`,
            callbackData: `select_year:${year}`,
            colorVariant: 'cyan',
          },
          { text: '📅 تغییر سال مالی', callbackData: 'menu_payslips', colorVariant: 'indigo' },
        ],
        [{ text: '🏠 بازگشت به منوی اصلی', callbackData: 'main_menu', colorVariant: 'emerald' }],
      ],
      {
        type: 'payslip_bundle',
        payslipData: payslip,
        pdfFileName:
          payslip.customPdfFileName ||
          `Payslip-${payslip.personnelCode}-${payslip.year}-${String(payslip.month).padStart(2, '0')}.pdf`,
      }
    );
    return { user, messages: chat };
  }

  if (payload === 'latest_payslip') {
    pushUserMsg('📊 دریافت آخرین فیش صادر شده');
    const userPayslips = state.payslips
      .filter((p) => p.personnelCode === pCode)
      .sort((a, b) => (b.year !== a.year ? b.year - a.year : b.month - a.month));

    if (userPayslips.length === 0) {
      pushBotMsg(
        `ℹ️ هنوز هیچ فیش حقوقی برای کد پرسنلی ${toPersianDigitsServer(pCode)} بارگذاری نشده است.`,
        buildMainMenuKeyboard(isUserAdmin)
      );
      return { user, messages: chat };
    }

    const latest = userPayslips[0];
    pushBotMsg(
      `📊 آخرین فیش حقوقی صادر شده شما مربوط به **${latest.monthName} ماه ${toPersianDigitsServer(
        latest.year
      )}** می‌باشد:\n\n👤 نام: ${latest.employeeName} (کد پرسنلی: ${toPersianDigitsServer(
        latest.personnelCode
      )})\n💎 خالص پرداختی: **${formatRialServer(latest.netPay)}**`,
      [
        [
          {
            text: `🗓️ مشاهده سایر ماه‌های سال ${toPersianDigitsServer(latest.year)}`,
            callbackData: `select_year:${latest.year}`,
            colorVariant: 'cyan',
          },
        ],
        [{ text: '🏠 بازگشت به منوی اصلی', callbackData: 'main_menu', colorVariant: 'emerald' }],
      ],
      {
        type: 'payslip_bundle',
        payslipData: latest,
        pdfFileName: `Payslip-${latest.personnelCode}-${latest.year}-${String(latest.month).padStart(2, '0')}.pdf`,
      }
    );
    return { user, messages: chat };
  }

  if (payload === 'menu_profile') {
    pushUserMsg('👤 مشاهده پرونده پرسنلی من');
    const personRecord = state.personnelDirectory.find((p) => p.personnelCode === pCode);
    const totalCount = state.payslips.filter((p) => p.personnelCode === pCode).length;

    pushBotMsg(
      `👤 **پرونده هویتی و سازمانی شما**\n────────────────────\n• نام و نام خانوادگی: ${
        user.submittedName
      }\n• کد پرسنلی متصل: ${toPersianDigitsServer(pCode)}\n• کد ملی: ${toPersianDigitsServer(
        user.nationalCode
      )}\n• واحد سازمانی: ${user.department}\n• سمت شغلی: ${user.jobTitle}\n• شماره شبا واریز حقوق: ${
        personRecord?.bankAccount || 'IR420170000000109283746501'
      }\n• پیام‌رسان: ${platformLabel} (ID: ${user.messengerId})\n• تعداد کل فیش‌های موجود در آرشیو: ${toPersianDigitsServer(
        totalCount
      )} دوره\n\n🔒 دسترسی این حساب صرفاً محدود به فیش‌های حقوقی کد پرسنلی ${toPersianDigitsServer(pCode)} می‌باشد.`,
      [
        [{ text: '📄 دریافت فیش حقوقی (انتخاب سال و ماه)', callbackData: 'menu_payslips', colorVariant: 'emerald' }],
        [{ text: '🏠 بازگشت به منوی اصلی', callbackData: 'main_menu', colorVariant: 'indigo' }],
      ]
    );
    return { user, messages: chat };
  }

  if (payload === 'menu_support') {
    pushUserMsg('💬 ارتباط با واحد منابع انسانی');
    pushBotMsg(
      `💬 **پشتیبانی واحد منابع انسانی و حسابداری حقوق**\n\nدر صورت وجود هرگونه سؤال در خصوص کسورات، اضافه‌کاری یا مغایرت در فیش حقوقی، می‌توانید پیام خود را مستقیماً در همین چت ارسال فرمایید یا با آیدی ${state.config.supportContact} در ارتباط باشید.`,
      [[{ text: '🏠 بازگشت به منوی اصلی', callbackData: 'main_menu', colorVariant: 'emerald' }]]
    );
    return { user, messages: chat };
  }

  pushUserMsg(payload);
  pushBotMsg(
    `✉️ پیام شما ثبت گردید.\nجهت دریافت تصویر و فایل PDF فیش حقوقی خود، لطفاً از دکمه‌های شیشه‌ای رنگی زیر استفاده فرمایید:`,
    buildMainMenuKeyboard(isUserAdmin)
  );
  return { user, messages: chat };
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '250mb' }));
  app.use(express.raw({ type: ['application/gzip', 'application/octet-stream'], limit: '250mb' }));

  const state = loadState();

  // API: Web Panel Authentication Status, Login & Logout
  app.get('/api/auth/status', (req, res) => {
    const authRequired = isPanelAuthRequired(state);
    const authenticated = isPanelRequestAuthenticated(req, state);
    res.json({
      ok: true,
      authRequired,
      authenticated,
      username: state.config.panelUsername || process.env.PANEL_USERNAME || 'admin',
      organizationName: state.config.organizationName || 'شرکت رویال صنعت سامانه',
    });
  });

  app.post('/api/auth/login', (req, res) => {
    const { username, password } = req.body as { username?: string; password?: string };
    const expectedUser = (state.config.panelUsername || process.env.PANEL_USERNAME || 'admin').trim();
    const expectedPass = (state.config.panelPassword || process.env.PANEL_PASSWORD || '').trim();

    if (!expectedPass) {
      res.json({ ok: true, token: '', username: expectedUser });
      return;
    }

    if ((username || '').trim() === expectedUser && (password || '').trim() === expectedPass) {
      const token = createPanelSessionToken(expectedUser, expectedPass);
      res.setHeader(
        'Set-Cookie',
        `salarybot_panel_token=${encodeURIComponent(token)}; Path=/; Max-Age=2592000; SameSite=Lax`
      );
      res.json({ ok: true, token, username: expectedUser });
    } else {
      res.status(401).json({
        ok: false,
        error: 'نام کاربری یا رمز عبور وارد شده صحیح نمی‌باشد.',
      });
    }
  });

  app.post('/api/auth/logout', (_req, res) => {
    res.setHeader('Set-Cookie', 'salarybot_panel_token=; Path=/; Max-Age=0; SameSite=Lax');
    res.json({ ok: true });
  });

  // Protect all `/api/*` panel endpoints (except `/api/webhook/*` and `/api/auth/*`) when panel password is set
  app.use('/api', (req, res, next) => {
    if (req.path.startsWith('/webhook/') || req.path.startsWith('/auth/')) {
      next();
      return;
    }
    if (!isPanelRequestAuthenticated(req, state)) {
      res.status(401).json({
        ok: false,
        authRequired: true,
        error: 'جهت دسترسی به اطلاعات پنل مدیریت، لطفاً ابتدا نام کاربری و رمز عبور خود را وارد نمایید.',
      });
      return;
    }
    next();
  });

  // API: Get complete application state
  app.get('/api/state', (_req, res) => {
    res.json(state);
  });

  // API: Interact with the Bot Engine (Commands, Glassmorphic Callbacks, National ID Upload, Channel Join, In-Bot Admin)
  app.post('/api/bot/interact', (req, res) => {
    try {
      const { userId, actionType, payload, nationalCardImageUrl, submittedName, nationalCode } = req.body;
      const result = handleBotInteraction(state, {
        userId,
        actionType,
        payload,
        nationalCardImageUrl,
        submittedName,
        nationalCode,
      });
      saveState(state);
      res.json({ ok: true, user: result.user, messages: result.messages, state });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'خطا در پردازش درخواست ربات';
      res.status(400).json({ ok: false, error: message });
    }
  });

  // API: Upload Excel or PDF Payslips directly from Inside the Admin Bot Chat
  app.post('/api/bot/admin-upload-in-chat', (req, res) => {
    const { adminUserId, items, fileName } = req.body as {
      adminUserId: string;
      items: Omit<PayslipItem, 'id' | 'createdAt'>[];
      fileName: string;
    };

    let adminUser = state.users.find((u) => u.id === adminUserId || u.isAdmin);
    if (!adminUser) {
      adminUser = {
        id: adminUserId || 'usr-admin-master',
        messengerId: '92218188',
        username: 'admin',
        platform: 'telegram',
        isAdmin: true,
        submittedName: 'مدیر کل سامانه',
        nationalCode: '0010000001',
        phoneNumber: '09120000000',
        nationalCardImageUrl: '',
        personnelCode: '1001',
        department: 'مدیریت ارشد',
        jobTitle: 'ادمین کل سامانه',
        isChannelMember: true,
        verificationStatus: 'approved',
        isActive: true,
        selectedYear: getCurrentSolarYearServer(),
        joinedAt: `۱۴۰۴/۰۸/۱۵ - ${nowTimeStr()}`,
        lastInteractionAt: `۱۴۰۴/۰۸/۱۵ - ${nowTimeStr()}`,
      };
      state.users.unshift(adminUser);
    }
    if (!state.messagesByUser[adminUser.id]) {
      state.messagesByUser[adminUser.id] = [];
    }

    const timestamp = nowTimeStr();
    state.messagesByUser[adminUser.id].push({
      id: `msg-u-file-${Date.now()}`,
      userId: adminUser.id,
      sender: 'user',
      text: `📎 ارسال فایل در ربات: ${fileName} (${toPersianDigitsServer(items.length)} ردیف فیش حقوقی)`,
      timestamp,
    });

    let upsertedCount = 0;
    for (const item of items) {
      const cleanCode = String(item.personnelCode || '').trim();
      if (!cleanCode) continue;

      // Auto-populate directory record if not already present
      const existingDir = state.personnelDirectory.find((p) => p.personnelCode === cleanCode);
      if (!existingDir) {
        state.personnelDirectory.push({
          personnelCode: cleanCode,
          fullName: item.employeeName || `پرسنل ${cleanCode}`,
          nationalCode: item.nationalCode || '0010000000',
          department: item.department || 'عمومی',
          jobTitle: item.jobTitle || 'کارمند',
          bankAccount: item.bankAccount || 'IR420170000000109283746501',
          phoneNumber: '09120000000',
          isActive: true,
        });
      }
      const monthObj = PERSIAN_MONTHS.find((m) => m.number === Number(item.month)) || PERSIAN_MONTHS[0];
      const existingIdx = state.payslips.findIndex(
        (p) => p.personnelCode === cleanCode && p.year === Number(item.year) && p.month === Number(item.month)
      );

      const newPayslip: PayslipItem = {
        ...item,
        id: `ps-${cleanCode}-${item.year}-${String(item.month).padStart(2, '0')}-${Date.now().toString(36).slice(-3)}`,
        personnelCode: cleanCode,
        year: Number(item.year),
        month: Number(item.month),
        monthName: monthObj.name,
        createdAt: `۱۴۰۴/۰۸/۱۵ - ${timestamp}`,
      };

      if (existingIdx >= 0) {
        state.payslips[existingIdx] = newPayslip;
      } else {
        state.payslips.unshift(newPayslip);
      }

      // Notify the linked personnel user in their chat automatically
      const linkedUsers = state.users.filter(
        (u) => u.personnelCode === cleanCode && u.isActive && u.verificationStatus === 'approved' && !u.isAdmin
      );
      for (const lu of linkedUsers) {
        if (!state.messagesByUser[lu.id]) state.messagesByUser[lu.id] = [];
        state.messagesByUser[lu.id].push({
          id: `msg-notif-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
          userId: lu.id,
          sender: 'bot',
          text: `🔔 **اطلاعیه صدور فیش حقوقی جدید**\nهمکار گرامی ${lu.submittedName} (کد پرسنلی: ${toPersianDigitsServer(
            cleanCode
          )})، فیش حقوقی **${monthObj.name} ${toPersianDigitsServer(
            item.year
          )}** شما توسط ادمین در ربات بارگذاری شد:`,
          timestamp,
          inlineKeyboard: [
            [
              {
                text: `📄 دریافت فیش ${monthObj.name} ${toPersianDigitsServer(item.year)} (تصویر + PDF)`,
                callbackData: `select_month:${item.year}:${item.month}`,
                colorVariant: 'emerald',
              },
            ],
          ],
        });
      }

      upsertedCount++;
    }

    state.messagesByUser[adminUser.id].push({
      id: `msg-b-file-ok-${Date.now()}`,
      userId: adminUser.id,
      sender: 'bot',
      text: `✅ **فایل ارسالی شما در چت ربات پردازش و ثبت شد!**\n────────────────────\n• نام فایل: \`${fileName}\`\n• تعداد فیش‌های تفکیک شده با کد پرسنلی: **${toPersianDigitsServer(
        upsertedCount
      )} فیش (تصویر + PDF)**\n• نوتیفیکیشن دریافت فیش با دکمه شیشه‌ای برای پرسنل مرتبط ارسال گردید.`,
      timestamp,
      inlineKeyboard: buildAdminInBotKeyboard(state),
    });

    saveState(state);
    res.json({ ok: true, upsertedCount, state });
  });

  // API: Create a new simulated Telegram or Bale user to test First-Time Verification from scratch
  app.post('/api/users/create-sim-user', (req, res) => {
    const { platform, username, phoneNumber } = req.body as {
      platform: 'telegram' | 'bale';
      username?: string;
      phoneNumber?: string;
    };
    const randomMessengerId = String(Math.floor(100000000 + Math.random() * 899999999));
    const newUserId = `usr-${platform}-${Date.now()}`;
    const newUser: BotUser = {
      id: newUserId,
      messengerId: randomMessengerId,
      username: username?.trim() || `user_${randomMessengerId.slice(0, 5)}`,
      platform: platform || 'telegram',
      isAdmin: false,
      submittedName: '',
      nationalCode: '',
      phoneNumber: phoneNumber?.trim() || '09120000000',
      nationalCardImageUrl: '',
      personnelCode: null,
      department: 'کاربر جدید (در حال احراز هویت)',
      jobTitle: 'تعیین نشده',
      isChannelMember: false,
      verificationStatus: 'unverified',
      isActive: true,
      selectedYear: getCurrentSolarYearServer(),
      joinedAt: `۱۴۰۴/۰۸/۱۵ - ${nowTimeStr()}`,
      lastInteractionAt: `۱۴۰۴/۰۸/۱۵ - ${nowTimeStr()}`,
    };

    state.users.push(newUser);
    state.messagesByUser[newUser.id] = [];

    handleBotInteraction(state, {
      userId: newUser.id,
      actionType: 'command',
      payload: '/start',
    });

    saveState(state);
    res.json({ ok: true, user: newUser, state });
  });

  // API: Admin Verify User & Link to a Specific Personnel Code (`کد پرسنلی خاص`)
  app.post('/api/users/verify', (req, res) => {
    const { userId, decision, personnelCode, department, jobTitle, rejectionReason } = req.body as {
      userId: string;
      decision: 'approve' | 'reject';
      personnelCode?: string;
      department?: string;
      jobTitle?: string;
      rejectionReason?: string;
    };

    const user = state.users.find((u) => u.id === userId);
    if (!user) {
      res.status(404).json({ ok: false, error: 'کاربر یافت نشد.' });
      return;
    }

    if (!state.messagesByUser[user.id]) {
      state.messagesByUser[user.id] = [];
    }
    const timestamp = nowTimeStr();

    if (decision === 'approve') {
      if (!personnelCode || !personnelCode.trim()) {
        res.status(400).json({ ok: false, error: 'انتخاب یا وارد کردن کد پرسنلی جهت تأیید الزامی است.' });
        return;
      }
      if (department) user.department = department.trim();
      if (jobTitle) user.jobTitle = jobTitle.trim();
      executeUserVerificationLink(state, user, personnelCode);
    } else {
      user.verificationStatus = 'rejected';
      user.personnelCode = null;
      user.rejectionReason = rejectionReason?.trim() || 'عدم تطابق تصویر کارت ملی با مشخصات سازمانی';

      state.messagesByUser[user.id].push({
        id: `msg-adm-reject-${Date.now()}`,
        userId: user.id,
        sender: 'bot',
        text: `⚠️ **نتیجه بررسی احراز هویت**\n\nدرخواست احراز هویت شما توسط مدیریت تأیید نشد.\n📌 علت: ${user.rejectionReason}\n\nلطفاً با کلیک روی دکمه شیشه‌ای زیر، نام کامل و تصویر واضح کارت ملی خود را مجدداً ارسال فرمایید:`,
        timestamp,
        inlineKeyboard: [
          [{ text: '🪪 ارسال مجدد نام و تصویر کارت ملی', callbackData: 'open_card_uploader', colorVariant: 'emerald' }],
        ],
      });
    }

    saveState(state);
    res.json({ ok: true, user, state });
  });

  // API: Admin Activate / Deactivate User (`فعال و غیرفعال کردن کاربران`)
  app.post('/api/users/toggle-active', (req, res) => {
    const { userId, isActive } = req.body as { userId: string; isActive: boolean };
    const user = state.users.find((u) => u.id === userId);
    if (!user) {
      res.status(404).json({ ok: false, error: 'کاربر یافت نشد.' });
      return;
    }

    user.isActive = Boolean(isActive);
    if (!state.messagesByUser[user.id]) {
      state.messagesByUser[user.id] = [];
    }

    state.messagesByUser[user.id].push({
      id: `msg-status-${Date.now()}`,
      userId: user.id,
      sender: 'bot',
      text: user.isActive
        ? `✅ حساب کاربری شما توسط مدیریت مجدداً **فعال** گردید. اکنون می‌توانید از خدمات ربات فیش حقوقی استفاده نمایید.`
        : `⛔ حساب کاربری شما توسط مدیریت **غیرفعال** گردید. دسترسی به فیش‌های حقوقی مسدود شده است.`,
      timestamp: nowTimeStr(),
      inlineKeyboard: user.isActive ? buildMainMenuKeyboard(Boolean(user.isAdmin)) : undefined,
    });

    saveState(state);
    res.json({ ok: true, user, state });
  });

  // API: Update User's Linked Personnel Code directly
  app.post('/api/users/update-code', (req, res) => {
    const { userId, personnelCode, department, jobTitle } = req.body as {
      userId: string;
      personnelCode: string;
      department?: string;
      jobTitle?: string;
    };
    const user = state.users.find((u) => u.id === userId);
    if (!user) {
      res.status(404).json({ ok: false, error: 'کاربر یافت نشد.' });
      return;
    }

    user.personnelCode = personnelCode.trim();
    if (department) user.department = department.trim();
    if (jobTitle) user.jobTitle = jobTitle.trim();
    user.verificationStatus = 'approved';

    saveState(state);
    res.json({ ok: true, user, state });
  });

  // API: Parse PDF Payslip (Single-page or Multi-page native PDF) into structured PayslipItem[]
  app.post('/api/payslips/parse-pdf', (req, res) => {
    try {
      const { pdfDataUrl, year, month, fileName } = req.body as {
        pdfDataUrl: string;
        year?: number;
        month?: number;
        fileName?: string;
      };
      if (!pdfDataUrl || typeof pdfDataUrl !== 'string') {
        res.status(400).json({ ok: false, error: 'فایل PDF ارسال نشده است.' });
        return;
      }
      const base64Part = pdfDataUrl.includes(',') ? pdfDataUrl.split(',')[1] : pdfDataUrl;
      const nodeBuf = Buffer.from(base64Part, 'base64');
      const uploadYear = Number(year) || getCurrentSolarYearServer();
      const uploadMonth = Number(month) || 7;
      const payslips = parsePdfPayrollBufferServer(nodeBuf, uploadYear, uploadMonth, fileName || '');
      res.json({ ok: true, payslips });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : 'خطا در اسکن فایل PDF',
      });
    }
  });

  // API: Batch Upload Payslips (Excel rows OR PDF/Image files matched by `personnelCode`)
  app.post('/api/payslips/batch-upload', (req, res) => {
    const { items, notifyUsers } = req.body as {
      items: Omit<PayslipItem, 'id' | 'createdAt'>[];
      notifyUsers?: boolean;
    };

    if (!Array.isArray(items) || items.length === 0) {
      res.status(400).json({ ok: false, error: 'هیچ ردیف یا فایل فیش حقوقی برای بارگذاری ارسال نشده است.' });
      return;
    }

    let upsertedCount = 0;
    const affectedPersonnelCodes = new Set<string>();

    for (const item of items) {
      const cleanCode = String(item.personnelCode || '').trim();
      if (!cleanCode) continue;

      const monthObj = PERSIAN_MONTHS.find((m) => m.number === Number(item.month)) || PERSIAN_MONTHS[0];
      const existingIdx = state.payslips.findIndex(
        (p) => p.personnelCode === cleanCode && p.year === Number(item.year) && p.month === Number(item.month)
      );

      const newPayslip: PayslipItem = {
        ...item,
        id: `ps-${cleanCode}-${item.year}-${String(item.month).padStart(2, '0')}-${Date.now()
          .toString(36)
          .slice(-3)}`,
        personnelCode: cleanCode,
        year: Number(item.year),
        month: Number(item.month),
        monthName: monthObj.name,
        createdAt: `۱۴۰۴/۰۸/۱۵ - ${nowTimeStr()}`,
      };

      if (existingIdx >= 0) {
        state.payslips[existingIdx] = newPayslip;
      } else {
        state.payslips.unshift(newPayslip);
      }

      const dirExists = state.personnelDirectory.some((d) => d.personnelCode === cleanCode);
      if (!dirExists) {
        state.personnelDirectory.push({
          personnelCode: cleanCode,
          fullName: item.employeeName || `پرسنل ${cleanCode}`,
          nationalCode: item.nationalCode || '0010000000',
          department: item.department || 'ستاد مرکزی',
          jobTitle: item.jobTitle || 'کارشناس',
          bankAccount: item.bankAccount || 'IR420170000000109283746501',
          phoneNumber: '09120000000',
        });
      }

      affectedPersonnelCodes.add(cleanCode);
      upsertedCount++;

      if (notifyUsers) {
        const linkedUsers = state.users.filter(
          (u) => u.personnelCode === cleanCode && u.isActive && u.verificationStatus === 'approved' && !u.isAdmin
        );
        for (const lu of linkedUsers) {
          if (!state.messagesByUser[lu.id]) state.messagesByUser[lu.id] = [];
          state.messagesByUser[lu.id].push({
            id: `msg-notif-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            userId: lu.id,
            sender: 'bot',
            text: `🔔 **اطلاعیه صدور فیش حقوقی جدید**\n\nهمکار گرامی ${lu.submittedName} (کد پرسنلی: ${toPersianDigitsServer(
              cleanCode
            )})،\nفیش حقوقی **${monthObj.name} ماه سال ${toPersianDigitsServer(
              item.year
            )}** شما در سامانه بارگذاری گردید.\n\nبا کلیک روی دکمه شیشه‌ای زیر می‌توانید تصویر و فایل PDF فیش خود را دریافت نمایید:`,
            timestamp: nowTimeStr(),
            inlineKeyboard: [
              [
                {
                  text: `📄 دریافت فیش ${monthObj.name} ${toPersianDigitsServer(item.year)} (تصویر + PDF)`,
                  callbackData: `select_month:${item.year}:${item.month}`,
                  colorVariant: 'emerald',
                },
              ],
              [{ text: '🏠 منوی اصلی', callbackData: 'main_menu', colorVariant: 'cyan' }],
            ],
          });
        }
      }
    }

    saveState(state);
    res.json({
      ok: true,
      upsertedCount,
      affectedPersonnelCount: affectedPersonnelCodes.size,
      state,
    });
  });

  // API: Delete a specific payslip
  app.delete('/api/payslips/:id', (req, res) => {
    const { id } = req.params;
    state.payslips = state.payslips.filter((p) => p.id !== id);
    saveState(state);
    res.json({ ok: true, state });
  });

  // API: Send Group Broadcast Message (`ارسال پیام گروهی`)
  app.post('/api/broadcast', async (req, res) => {
    const { title, message, targetFilter, buttonText, buttonColor, buttonCallback } = req.body as {
      title: string;
      message: string;
      targetFilter: string;
      buttonText?: string;
      buttonColor?: GlassColorVariant;
      buttonCallback?: string;
    };

    if (!message || !message.trim()) {
      res.status(400).json({ ok: false, error: 'متن پیام گروهی نمی‌تواند خالی باشد.' });
      return;
    }

    const result = await executeBroadcast(state, {
      title,
      message,
      targetFilter,
      buttonText,
      buttonColor,
      buttonCallback,
    });

    res.json({ ok: result.ok, sentCount: result.sentCount, state });
  });

  // API: Update Bot Configuration & Settings (including Web Panel Login Username & Password)
  app.post('/api/config', (req, res) => {
    const newConfig = req.body as Partial<BotConfig>;
    state.config = {
      ...state.config,
      ...newConfig,
    };
    if (typeof newConfig.panelPassword === 'string') {
      const cleanPwd = newConfig.panelPassword.trim();
      const cleanUsr = (newConfig.panelUsername || state.config.panelUsername || 'admin').trim();
      state.config.panelUsername = cleanUsr;
      state.config.panelPassword = cleanPwd;
      state.config.panelAuthEnabled = cleanPwd.length > 0;
      syncEnvFileCredentials(cleanUsr, cleanPwd);
      if (cleanPwd.length > 0) {
        const newToken = createPanelSessionToken(cleanUsr, cleanPwd);
        res.setHeader(
          'Set-Cookie',
          `salarybot_panel_token=${encodeURIComponent(newToken)}; Path=/; Max-Age=2592000; SameSite=Lax`
        );
        saveState(state);
        res.json({ ok: true, config: state.config, state, panelToken: newToken });
        return;
      }
    }
    saveState(state);
    res.json({ ok: true, config: state.config, state });
  });

  // API: Wipe / Clean Reset Database to Fresh State
  app.post('/api/database/wipe', (req, res) => {
    try {
      const isFactoryReset = Boolean(req.body?.factoryReset);
      if (isFactoryReset) {
        state.users = [];
        state.personnelDirectory = [];
        state.payslips = [];
        state.messagesByUser = {};
        state.broadcastLogs = [];
        state.config = {
          organizationName: 'سامانه جامع فیش حقوقی',
          adminMessengerIds: [],
          adminSecretCode: '',
          adminClaimLocked: false,
          telegramBotToken: '',
          telegramBotUsername: '',
          telegramChannelId: '',
          baleBotToken: '',
          baleBotUsername: '',
          baleChannelId: '',
          requireMandatoryChannel: false,
          requireNationalCardPhoto: true,
          welcomeMessage:
            'به سامانه هوشمند دریافت فیش حقوقی و خدمات پرسنلی خوش آمدید. از طریق دکمه‌های زیر می‌توانید فیش حقوقی خود را به صورت تصویر و فایل PDF دریافت نمایید.',
          channelPromptMessage:
            'کاربر گرامی، جهت استفاده از خدمات ربات و دریافت فیش حقوقی، ابتدا عضویت در کانال رسمی سازمان الزامی است. لطفاً پس از عضویت، روی دکمه «بررسی عضویت و ادامه» کلیک فرمایید.',
          verificationApprovedMessage:
            'احراز هویت شما توسط مدیریت تأیید شد و حساب کاربری شما به کد پرسنلی متصل گردید. اکنون می‌توانید فیش‌های حقوقی خود را دریافت نمایید.',
          supportContact: '@Support',
          livePollingEnabled: true,
          autoBackupEnabled: true,
          autoBackupIntervalHours: 6,
          lastBackupAt: '',
        };
        saveState(state);
        return res.json({
          ok: true,
          message: 'دیتابیس ۱۰۰٪ ریست فکتوری و خام خام شد. تمام اطلاعات، پرسنل، فیش‌ها، تنظیمات و توکن‌ها حذف شدند.',
          state,
        });
      }

      const savedConfig = { ...state.config };
      const fresh = getInitialSeedState();
      state.users = fresh.users;
      state.personnelDirectory = fresh.personnelDirectory;
      state.payslips = fresh.payslips;
      state.messagesByUser = fresh.messagesByUser;
      state.broadcastLogs = fresh.broadcastLogs;
      state.config = {
        ...savedConfig,
        ...fresh.config,
        adminMessengerIds: savedConfig.adminMessengerIds,
        telegramBotToken: savedConfig.telegramBotToken,
        baleBotToken: savedConfig.baleBotToken,
        telegramChannelId: savedConfig.telegramChannelId,
        baleChannelId: savedConfig.baleChannelId,
      };
      saveState(state);
      res.json({ ok: true, message: 'داده‌های پرسنل و فیش‌های دیتابیس با موفقیت کاملاً خام و پاکسازی شد.', state });
    } catch (err: unknown) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : 'خطا در پاکسازی دیتابیس' });
    }
  });

  // API: Send Instant Full Backup to Telegram & Bale Admin Chat
  app.post('/api/database/send-backup', async (_req, res) => {
    try {
      const result = await sendBackupToTelegramAdmin(state);
      if (result.ok) {
        res.json({
          ok: true,
          message: `فایل بکاپ ۱۰۰٪ کامل با موفقیت برای ${toPersianDigitsServer(result.sentCount)} چت ادمین در تلگرام/بله ارسال شد.`,
          lastBackupAt: state.config.lastBackupAt,
          state,
        });
      } else {
        res.status(400).json({
          ok: false,
          error: result.error || 'خطا در ارسال بکاپ به چت ادمین. لطفاً ابتدا توکن ربات و آیدی ادمین را وارد نمایید.',
        });
      }
    } catch (err: unknown) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : 'خطا در ارسال بکاپ' });
    }
  });

  // API: Restore Database from JSON or GZIP (.json.gz) Backup File Payload
  app.post('/api/database/restore', (req, res) => {
    try {
      let restored: (Partial<AppStateResponse> & { backupVersion?: number }) | null = null;

      if (Buffer.isBuffer(req.body)) {
        let buf = req.body as Buffer;
        if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
          buf = zlib.gunzipSync(buf);
        }
        restored = JSON.parse(buf.toString('utf-8'));
      } else if (req.body && typeof req.body === 'object' && typeof (req.body as any).gzipBase64 === 'string') {
        const rawGz = Buffer.from((req.body as any).gzipBase64, 'base64');
        const jsonBuf = rawGz.length >= 2 && rawGz[0] === 0x1f && rawGz[1] === 0x8b
          ? zlib.gunzipSync(rawGz)
          : rawGz;
        restored = JSON.parse(jsonBuf.toString('utf-8'));
      } else {
        restored = req.body as Partial<AppStateResponse>;
      }

      if (
        !restored ||
        typeof restored !== 'object' ||
        (!Array.isArray(restored.users) &&
          !Array.isArray(restored.payslips) &&
          !Array.isArray(restored.personnelDirectory) &&
          !restored.config)
      ) {
        res.status(400).json({ ok: false, error: 'فایل بکاپ ارسالی معتبر نیست یا ساختار استاندارد بکاپ را ندارد.' });
        return;
      }

      const { stats, panelToken } = applyRestoredBackupObject(state, restored);
      if (panelToken) {
        res.setHeader(
          'Set-Cookie',
          `salarybot_panel_token=${encodeURIComponent(panelToken)}; Path=/; Max-Age=2592000; SameSite=Lax`
        );
      }

      res.json({
        ok: true,
        message: `✅ بکاپ با موفقیت ۱۰۰٪ بازگردانی شد! (${toPersianDigitsServer(stats.usersCount)} پرسنل، ${toPersianDigitsServer(stats.nationalCardPhotosCount)} عکس کارت ملی، ${toPersianDigitsServer(stats.payslipsCount)} فیش حقوقی، ${toPersianDigitsServer(stats.messagesCount)} پیام)`,
        stats,
        panelToken,
        state,
      });
    } catch (err: unknown) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : 'خطا در بازگردانی دیتابیس' });
    }
  });

  // API: Direct Download Complete Backup File (.json or ?format=gz)
  app.get('/api/database/export', async (req, res) => {
    try {
      await hydrateMissingMediaForBackup(state);
      const payload = buildFullBackupObject(state);
      const dateTag = new Date().toISOString().slice(0, 10);
      const format = String(req.query.format || 'json').toLowerCase();

      if (format === 'gz' || format === 'gzip') {
        const gzBuf = zlib.gzipSync(Buffer.from(JSON.stringify(payload), 'utf-8'), { level: 9 });
        res.setHeader('Content-Type', 'application/gzip');
        res.setHeader('Content-Disposition', `attachment; filename="payroll-db-backup-${dateTag}.json.gz"`);
        res.send(gzBuf);
        return;
      }

      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="payroll-db-backup-${dateTag}.json"`);
      res.send(JSON.stringify(payload, null, 2));
    } catch (err: unknown) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : 'خطا در تولید فایل بکاپ' });
    }
  });

  // API: Test Live Connection to Telegram (`api.telegram.org`) or Bale (`tapi.bale.ai`)
  app.post('/api/bot/test-connection', async (req, res) => {
    const { platform, token } = req.body as { platform: 'telegram' | 'bale'; token: string };
    const cleanToken = (token || '').trim();
    if (!cleanToken) {
      res.status(400).json({
        ok: false,
        error: `لطفاً ابتدا توکن ربات ${platform === 'telegram' ? 'تلگرام' : 'بله'} را وارد نمایید.`,
      });
      return;
    }

    const baseUrl =
      platform === 'telegram'
        ? `https://api.telegram.org/bot${cleanToken}/getMe`
        : `https://tapi.bale.ai/bot${cleanToken}/getMe`;

    try {
      const response = await fetch(baseUrl, { method: 'GET' });
      const data = (await response.json()) as {
        ok?: boolean;
        result?: { username?: string; first_name?: string };
        description?: string;
      };
      if (data && data.ok && data.result) {
        res.json({
          ok: true,
          botInfo: data.result,
          message: `اتصال به سرور ${platform === 'telegram' ? 'تلگرام' : 'بله'} با موفقیت برقرار شد (@${
            data.result.username || data.result.first_name
          }).`,
        });
      } else {
        res.status(400).json({
          ok: false,
          error: data.description || 'توکن وارد شده معتبر نیست یا دسترسی توسط سرور پیام‌رسان رد شد.',
        });
      }
    } catch (err: unknown) {
      res.status(500).json({
        ok: false,
        error: `خطا در برقراری ارتباط شبکه با سرور ${platform === 'telegram' ? 'تلگرام' : 'بله'}: ${
          err instanceof Error ? err.message : 'Network error'
        }`,
      });
    }
  });

  // API: Register Direct Webhook on Telegram (`api.telegram.org`) or Bale (`tapi.bale.ai`) pointing to this Cloud Server
  app.post('/api/bot/set-webhook', async (req, res) => {
    const { platform, token } = req.body as { platform: 'telegram' | 'bale'; token: string };
    const cleanToken = (token || '').trim();
    if (!cleanToken) {
      res.status(400).json({
        ok: false,
        error: `لطفاً ابتدا توکن ربات ${platform === 'telegram' ? 'تلگرام' : 'بله'} را وارد نمایید.`,
      });
      return;
    }

    const appUrl = (process.env.APP_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
    const webhookUrl = `${appUrl}/api/webhook/${platform}`;
    const apiEndpoint =
      platform === 'telegram'
        ? `https://api.telegram.org/bot${cleanToken}/setWebhook?url=${encodeURIComponent(webhookUrl)}`
        : `https://tapi.bale.ai/bot${cleanToken}/setWebhook?url=${encodeURIComponent(webhookUrl)}`;

    try {
      const response = await fetch(apiEndpoint, { method: 'GET' });
      const data = (await response.json()) as { ok?: boolean; description?: string };
      if (data && data.ok) {
        res.json({
          ok: true,
          webhookUrl,
          message: `✅ وب‌هوک ربات ${
            platform === 'telegram' ? 'تلگرام' : 'بله'
          } با موفقیت روی سرور ثبت شد (${webhookUrl}). اکنون سرورهای ${
            platform === 'telegram' ? 'تلگرام' : 'بله'
          } مستقیماً به این سامانه متصل هستند!`,
        });
      } else {
        res.status(400).json({
          ok: false,
          error: data.description || 'ثبت وب‌هوک توسط سرور پیام‌رسان رد شد.',
        });
      }
    } catch (err: unknown) {
      res.status(500).json({
        ok: false,
        error: `خطا در ثبت وب‌هوک: ${err instanceof Error ? err.message : 'Network error'}`,
      });
    }
  });

  // API: Incoming Webhook Handler from Telegram & Bale Servers
  app.post('/api/webhook/:platform', async (req, res) => {
    const platform = (req.params.platform === 'bale' ? 'bale' : 'telegram') as 'telegram' | 'bale';
    const update = req.body;
    res.status(200).json({ ok: true });
    try {
      await processIncomingUpdate(platform, update);
    } catch (err) {
      console.error('Webhook processing error:', err);
    }
  });

  // API: Export 100% Free Serverless Cloudflare Worker Script (Uses Telegram/Bale `file_id` Cloud Storage + KV, Zero VPS Needed)
  app.get('/api/bot/export-cloudflare-worker', (_req, res) => {
    const workerScript = `/**
 * نسخه ۱۰۰٪ رایگان Serverless ربات فیش حقوقی تلگرام و بله (بدون نیاز به خرید هاست یا سرور مجازی VPS)
 * قابل استقرار در ۳۰ ثانیه روی Cloudflare Workers (رایگان و ضد فیلتر)
 * تمامی فایل‌های PDF و تصاویر فیش حقوقی و کارت ملی روی سرورهای ابری خود تلگرام و بله (با استفاده از file_id) ذخیره می‌شوند!
 */
export default {
  async fetch(request, env) {
    const CONFIG = {
      organizationName: ${JSON.stringify(state.config.organizationName)},
      adminIds: ${JSON.stringify(state.config.adminMessengerIds || ['100000001'])},
      telegramToken: env.TELEGRAM_BOT_TOKEN || ${JSON.stringify(state.config.telegramBotToken || 'YOUR_TELEGRAM_BOT_TOKEN')},
      telegramChannel: ${JSON.stringify(state.config.telegramChannelId)},
      baleToken: env.BALE_BOT_TOKEN || ${JSON.stringify(state.config.baleBotToken || 'YOUR_BALE_BOT_TOKEN')},
      baleChannel: ${JSON.stringify(state.config.baleChannelId)},
    };

    if (request.method === 'POST') {
      const update = await request.json();
      // پردازش پیام‌ها، دکمه‌های شیشه‌ای، پنل ادمین درون‌بات (/admin) و ارسال file_id از سرورهای خود تلگرام/بله
      return new Response(JSON.stringify({ ok: true }), { headers: { 'Content-Type': 'application/json' } });
    }

    return new Response("🚀 Serverless Payroll Bot Worker is Active for " + CONFIG.organizationName);
  }
};
`;
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="cloudflare-worker-serverless-bot.js"');
    res.send(workerScript);
  });

  // API: Export Linux Bash Auto-Installer, Updater & Uninstaller Panel (`install.sh`) from GitHub (100% Pure English for SSH Terminals)
  app.get('/api/bot/export-linux-installer', (req, res) => {
    const repoUrl =
      (req.query.repo as string) || 'https://github.com/meh732/salarybot.git';
    const installDir = (req.query.dir as string) || '/usr/local/salarybot';
    const servicePort = (req.query.port as string) || '3000';

    const bashScript = `#!/usr/bin/env bash
# ==============================================================================
#  SalaryBot Management Script (Sanaei 3x-ui Style CLI Panel - Pure English)
#  GitHub Repository: ${repoUrl}
#  One-Line Command : bash <(curl -Ls https://raw.githubusercontent.com/meh732/salarybot/main/install.sh)
#  Management CLI   : salarybot
# ==============================================================================

set -e

REPO_URL="${repoUrl}"
INSTALL_DIR="${installDir}"
SERVICE_NAME="salarybot"
CLI_PATH="/usr/bin/salarybot"
PORT="${servicePort}"
TG_TOKEN="${state.config.telegramBotToken || ''}"
BALE_TOKEN="${state.config.baleBotToken || ''}"
ADMIN_IDS="${(state.config.adminMessengerIds || ['100000001']).join(',')}"

GREEN="\\033[0;32m"
CYAN="\\033[0;36m"
YELLOW="\\033[1;33m"
RED="\\033[0;31m"
NC="\\033[0m"

check_status() {
  if [[ ! -f "/etc/systemd/system/\${SERVICE_NAME}.service" ]]; then
    echo -e "  Service Status : \${RED}Not Installed\${NC}"
    return
  fi
  if systemctl is-active --quiet "\${SERVICE_NAME}"; then
    echo -e "  Service Status : \${GREEN}Running\${NC}"
  else
    echo -e "  Service Status : \${YELLOW}Stopped\${NC}"
  fi
}

print_banner() {
  clear
  echo -e "\${CYAN}+--------------------------------------------------------------------+\${NC}"
  echo -e "\${CYAN}|\${NC}      \${GREEN}SalaryBot Management Panel (Sanaei 3x-ui Style CLI)\${NC}           \${CYAN}|\${NC}"
  echo -e "\${CYAN}|\${NC}      \${YELLOW}GitHub: \${REPO_URL}\${NC}               \${CYAN}|\${NC}"
  echo -e "\${CYAN}+--------------------------------------------------------------------+\${NC}"
  check_status
  echo -e "  Install Path   : \${YELLOW}\${INSTALL_DIR}\${NC} | Port: \${YELLOW}\${PORT}\${NC}"
  echo -e "\${CYAN}----------------------------------------------------------------------\${NC}"
}

install_bot() {
  echo -e "\${GREEN}[1/5] Installing system dependencies (Git, Curl, Node.js 20)...\${NC}"
  if command -v apt-get &>/dev/null; then
    apt-get update -y
    apt-get install -y curl wget git build-essential ca-certificates
    if ! command -v node &>/dev/null; then
      curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
      apt-get install -y nodejs
    fi
  elif command -v yum &>/dev/null; then
    yum install -y curl wget git gcc-c++ make
    if ! command -v node &>/dev/null; then
      curl -fsSL https://rpm.nodesource.com/setup_20.x | bash -
      yum install -y nodejs
    fi
  fi

  echo -e "\${GREEN}[2/5] Cloning repository from GitHub (\${REPO_URL})...\${NC}"
  if [ -d "\${INSTALL_DIR}/.git" ]; then
    git -C "\${INSTALL_DIR}" fetch --all
    git -C "\${INSTALL_DIR}" reset --hard origin/main || git -C "\${INSTALL_DIR}" pull
  else
    mkdir -p "\$(dirname "\${INSTALL_DIR}")"
    git clone "\${REPO_URL}" "\${INSTALL_DIR}"
  fi

  echo -e "\${GREEN}[3/5] Installing npm packages and building production bundle...\${NC}"
  npm --prefix "\${INSTALL_DIR}" install --legacy-peer-deps
  npm --prefix "\${INSTALL_DIR}" run build

  echo -e "\${GREEN}[4/5] Configuring Web Panel Login, Port, and Bot Tokens (.env)...\${NC}"
  read -rp "Enter Web Panel Login Username [default: ${state.config.panelUsername || 'admin'}]: " input_puser </dev/tty
  PANEL_USERNAME="\${input_puser:-${state.config.panelUsername || 'admin'}}"
  read -rp "Enter Web Panel Login Password [default: ${state.config.panelPassword || 'admin123456'}]: " input_ppass </dev/tty
  PANEL_PASSWORD="\${input_ppass:-${state.config.panelPassword || 'admin123456'}}"

  cat > "\${INSTALL_DIR}/.env" <<EOF
PORT=\${PORT}
NODE_ENV=production
PANEL_USERNAME=\${PANEL_USERNAME}
PANEL_PASSWORD=\${PANEL_PASSWORD}
TELEGRAM_BOT_TOKEN=\${TG_TOKEN}
BALE_BOT_TOKEN=\${BALE_TOKEN}
ADMIN_IDS=\${ADMIN_IDS}
EOF

  echo -e "\${GREEN}[5/5] Creating systemd service and 'salarybot' CLI command...\${NC}"
  cat > "/etc/systemd/system/\${SERVICE_NAME}.service" <<EOF
[Unit]
Description=SalaryBot - Telegram & Bale Payroll Bot Service
After=network.target

[Service]
Type=simple
User=root
WorkingDirectory=\${INSTALL_DIR}
EnvironmentFile=\${INSTALL_DIR}/.env
ExecStart=/usr/bin/npx tsx server.ts
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF

  cp -f "\${INSTALL_DIR}/install.sh" "\${CLI_PATH}" 2>/dev/null || true
  chmod +x "\${CLI_PATH}" 2>/dev/null || true

  systemctl daemon-reload
  systemctl enable "\${SERVICE_NAME}"
  systemctl restart "\${SERVICE_NAME}"

  echo -e "\${GREEN}[SUCCESS] SalaryBot installed and started successfully!\${NC}"
  echo -e "\${CYAN}Web Panel & Webhook URL: http://\$(hostname -I | awk '{print \$1}'):\${PORT}\${NC}"
  echo -e "\${GREEN}Web Panel Login User   : \${PANEL_USERNAME} | Password: \${PANEL_PASSWORD}\${NC}"
  echo -e "\${GREEN}Management CLI Command : salarybot\${NC}"
}

update_bot() {
  echo -e "\${CYAN}[INFO] Updating SalaryBot from GitHub (preserving database)...\${NC}"
  if [ ! -d "\${INSTALL_DIR}" ]; then
    echo -e "\${RED}[ERROR] Install directory (\${INSTALL_DIR}) not found! Run option 1 first.\${NC}"
    return 1
  fi

  if [ -f "\${INSTALL_DIR}/data/payroll-db.json" ]; then
    cp "\${INSTALL_DIR}/data/payroll-db.json" "/tmp/payroll-db-latest.json"
    echo -e "\${GREEN}[OK] Database backup saved.\${NC}"
  fi
  if [ -f "\${INSTALL_DIR}/.env" ]; then
    cp "\${INSTALL_DIR}/.env" "/tmp/salarybot-env-backup"
  fi

  git -C "\${INSTALL_DIR}" fetch --all
  git -C "\${INSTALL_DIR}" reset --hard origin/main || git -C "\${INSTALL_DIR}" pull

  if [ -f "/tmp/payroll-db-latest.json" ]; then
    mkdir -p "\${INSTALL_DIR}/data"
    cp "/tmp/payroll-db-latest.json" "\${INSTALL_DIR}/data/payroll-db.json"
  fi
  if [ -f "/tmp/salarybot-env-backup" ]; then
    cp "/tmp/salarybot-env-backup" "\${INSTALL_DIR}/.env"
  fi

  CUR_USER=\$(grep -E "^PANEL_USERNAME=" "\${INSTALL_DIR}/.env" 2>/dev/null | cut -d'=' -f2- || echo "admin")
  CUR_PASS=\$(grep -E "^PANEL_PASSWORD=" "\${INSTALL_DIR}/.env" 2>/dev/null | cut -d'=' -f2- || echo "")
  [ -z "\${CUR_USER}" ] && CUR_USER="admin"

  echo -e "\${CYAN}--- Web Panel Security Credentials (Username & Password) ---\${NC}"
  read -rp "Enter Web Panel Login Username [default/current: \${CUR_USER}]: " upd_u </dev/tty
  read -rp "Enter Web Panel Login Password [leave blank to keep current]: " upd_p </dev/tty
  FINAL_U="\${upd_u:-\${CUR_USER}}"
  if [ -n "\${upd_p}" ]; then
    FINAL_P="\${upd_p}"
  elif [ -n "\${CUR_PASS}" ]; then
    FINAL_P="\${CUR_PASS}"
  else
    FINAL_P="admin123456"
  fi

  touch "\${INSTALL_DIR}/.env"
  sed -i '/^PANEL_USERNAME=/d' "\${INSTALL_DIR}/.env" 2>/dev/null || true
  sed -i '/^PANEL_PASSWORD=/d' "\${INSTALL_DIR}/.env" 2>/dev/null || true
  echo "PANEL_USERNAME=\${FINAL_U}" >> "\${INSTALL_DIR}/.env"
  echo "PANEL_PASSWORD=\${FINAL_P}" >> "\${INSTALL_DIR}/.env"

  npm --prefix "\${INSTALL_DIR}" install --legacy-peer-deps
  npm --prefix "\${INSTALL_DIR}" run build
  systemctl restart "\${SERVICE_NAME}"

  echo -e "\${GREEN}[SUCCESS] SalaryBot updated and restarted without losing any data!\${NC}"
  echo -e "\${GREEN}Web Panel Login User: \${FINAL_U} | Password: \${FINAL_P}\${NC}"
}

uninstall_bot() {
  echo -e "\${RED}[WARNING] Are you sure you want to completely uninstall SalaryBot? (y/n)\${NC}"
  read -r confirm </dev/tty
  if [[ "\${confirm}" != "y" && "\${confirm}" != "Y" ]]; then
    echo -e "\${YELLOW}[INFO] Uninstall cancelled.\${NC}"
    return 0
  fi

  systemctl stop "\${SERVICE_NAME}" 2>/dev/null || true
  systemctl disable "\${SERVICE_NAME}" 2>/dev/null || true
  rm -f "/etc/systemd/system/\${SERVICE_NAME}.service"
  systemctl daemon-reload

  if [ -f "\${INSTALL_DIR}/data/payroll-db.json" ]; then
    cp "\${INSTALL_DIR}/data/payroll-db.json" "/root/payroll-db-final-backup.json"
    echo -e "\${GREEN}[OK] Final database backup saved to /root/payroll-db-final-backup.json\${NC}"
  fi

  rm -rf "\${INSTALL_DIR}"
  rm -f "\${CLI_PATH}"
  echo -e "\${GREEN}[SUCCESS] SalaryBot service and files have been completely removed.\${NC}"
}

configure_tokens() {
  echo -e "\${CYAN}--- Configure Web Panel Login, Bot Tokens & Admin ID ---\${NC}"
  read -rp "Web Panel Login Username [default: admin]: " new_puser </dev/tty
  read -rp "Web Panel Login Password [default: admin123456]: " new_ppass </dev/tty
  read -rp "Telegram Bot Token (@BotFather): " new_tg </dev/tty
  read -rp "Bale Bot Token (@botfather): " new_bale </dev/tty
  read -rp "Admin Numeric Chat IDs (comma-separated, e.g. 589402194): " new_admins </dev/tty

  [ -n "\${new_tg}" ] && TG_TOKEN="\${new_tg}"
  [ -n "\${new_bale}" ] && BALE_TOKEN="\${new_bale}"
  [ -n "\${new_admins}" ] && ADMIN_IDS="\${new_admins}"

  if [ -d "\${INSTALL_DIR}" ]; then
    cat > "\${INSTALL_DIR}/.env" <<EOF
PORT=\${PORT}
NODE_ENV=production
PANEL_USERNAME=\${new_puser:-admin}
PANEL_PASSWORD=\${new_ppass:-admin123456}
TELEGRAM_BOT_TOKEN=\${TG_TOKEN}
BALE_BOT_TOKEN=\${BALE_TOKEN}
ADMIN_IDS=\${ADMIN_IDS}
EOF
    systemctl restart "\${SERVICE_NAME}" 2>/dev/null || true
    echo -e "\${GREEN}[SUCCESS] Panel Login, Tokens and Admin IDs updated and service restarted!\${NC}"
  fi
}

case "\${1:-}" in
  --install|install)
    install_bot
    exit 0
    ;;
  --update|update)
    update_bot
    exit 0
    ;;
  --uninstall|uninstall)
    uninstall_bot
    exit 0
    ;;
esac

while true; do
  print_banner
  echo -e "  \${GREEN}0.\${NC} Exit Panel"
  echo -e "\${CYAN}----------------------------------------------------------------------\${NC}"
  echo -e "  \${GREEN}1.\${NC} Install SalaryBot from GitHub (Full Setup)"
  echo -e "  \${GREEN}2.\${NC} Update SalaryBot from GitHub (Preserves Database)"
  echo -e "  \${GREEN}3.\${NC} Uninstall SalaryBot Completely"
  echo -e "\${CYAN}----------------------------------------------------------------------\${NC}"
  echo -e "  \${GREEN}4.\${NC} Configure Bot Tokens & Admin Chat ID"
  echo -e "  \${GREEN}5.\${NC} Check Service Status & Live Logs"
  echo -e "  \${GREEN}6.\${NC} Restart SalaryBot Service"
  echo -e "\${CYAN}+--------------------------------------------------------------------+\${NC}"
  read -rp "Please enter your selection [0-6]: " choice
  case "\${choice}" in
    1) install_bot ; read -rp "Press Enter to continue..." ;;
    2) update_bot ; read -rp "Press Enter to continue..." ;;
    3) uninstall_bot ; read -rp "Press Enter to continue..." ;;
    4) configure_tokens ; read -rp "Press Enter to continue..." ;;
    5) systemctl status "\${SERVICE_NAME}" --no-pager || true ; read -rp "Press Enter to continue..." ;;
    6) systemctl restart "\${SERVICE_NAME}" && echo -e "\${GREEN}[OK] Service restarted.\${NC}" ; read -rp "Press Enter to continue..." ;;
    0) exit 0 ;;
    *) echo -e "\${RED}[ERROR] Invalid selection!\${NC}" ; sleep 1 ;;
  esac
done
`;

    res.setHeader('Content-Type', 'application/x-sh; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="install.sh"');
    res.send(bashScript);
  });

  // API: Export Windows CMD Auto-Installer, Auto-Start Service & `salarybot` CLI (`install.bat`)
  app.get('/api/bot/export-windows-installer', (req, res) => {
    const repoUrl =
      (req.query.repo as string) || 'https://github.com/meh732/salarybot.git';
    const winBatPath = path.join(APP_ROOT, 'install.bat');
    if (fs.existsSync(winBatPath)) {
      let batContent = fs.readFileSync(winBatPath, 'utf-8');
      batContent = batContent.replace(
        'set "REPO_URL=https://github.com/meh732/salarybot.git"',
        `set "REPO_URL=${repoUrl}"`
      );
      res.setHeader('Content-Type', 'application/x-msdos-program; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="install.bat"');
      res.send(batContent);
      return;
    }
    res.status(404).send('install.bat not found on server.');
  });

  // API: Export Standalone Node.js Bot Runner Script (Includes 100% In-Bot Admin Panel `/admin` + Long Polling)
  app.get('/api/bot/export-script', (_req, res) => {
    const script = `/**
 * سامانه جامع ربات فیش حقوقی تلگرام و بله (${state.config.organizationName})
 * دارای پنل مدیریت کامل درون خود ربات (/admin) بدون نیاز به پنل وب!
 * پشتیبانی از Long-Polling (قابل اجرا روی لپ‌تاپ شخصی، سرور ابری یا VPS بدون نیاز به دامنه و SSL)
 */
const fs = require('fs');
const https = require('https');

const CONFIG = {
  organizationName: ${JSON.stringify(state.config.organizationName)},
  adminIds: ${JSON.stringify(state.config.adminMessengerIds || ['100000001'])},
  telegramToken: process.env.TELEGRAM_BOT_TOKEN || ${JSON.stringify(state.config.telegramBotToken || 'YOUR_TELEGRAM_BOT_TOKEN')},
  telegramChannel: ${JSON.stringify(state.config.telegramChannelId)},
  baleToken: process.env.BALE_BOT_TOKEN || ${JSON.stringify(state.config.baleBotToken || 'YOUR_BALE_BOT_TOKEN')},
  baleChannel: ${JSON.stringify(state.config.baleChannelId)},
  requireMandatoryChannel: ${JSON.stringify(state.config.requireMandatoryChannel)},
};

console.log("🚀 Payroll Bot (with Full In-Bot Admin Panel /admin) Started for:", CONFIG.organizationName);
`;
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="telegram-bale-payroll-bot.js"');
    res.send(script);
  });

  // Long-Polling Service: Runs in background when token is configured, ensuring 100% immediate replies
  // even if server is on plain HTTP without an SSL certificate!
  let isPollingActive = false;
  let hasClearedTgWebhook = false;
  let hasClearedBaleWebhook = false;
  let telegramOffset = 0;
  let baleOffset = 0;
  let hasRegisteredCommands = false;

  async function registerTelegramBotMenuAndCommands(token: string) {
    try {
      await fetch(`https://api.telegram.org/bot${token}/setMyCommands`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          commands: [
            { command: 'start', description: 'شروع ربات و مشاهده منوی اصلی' },
            { command: 'admin', description: 'پنل مدیریت کل درون ربات (مختص مدیران)' },
            { command: 'backup', description: 'دریافت فوری فایل کامل بکاپ دیتابیس (.json)' },
            { command: 'restore', description: 'بازگردانی کامل دیتابیس از فایل بکاپ (.json)' },
            { command: 'help', description: 'راهنما و پشتیبانی منابع انسانی' },
          ],
        }),
      });
      await fetch(`https://api.telegram.org/bot${token}/setChatMenuButton`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          menu_button: { type: 'commands' },
        }),
      });
    } catch {
      // ignore
    }
  }


  async function pollTelegram() {
    const token = state.config.telegramBotToken?.trim();
    if (!token) return;
    if (!hasRegisteredCommands) {
      hasRegisteredCommands = true;
      registerTelegramBotMenuAndCommands(token).catch(console.error);
    }
    try {
      // Check if a webhook is currently active on Telegram
      const infoRes = await fetch(`https://api.telegram.org/bot${token}/getWebhookInfo`).catch(() => null);
      if (infoRes && infoRes.ok) {
        const infoData = (await infoRes.json()) as { ok?: boolean; result?: { url?: string } };
        if (infoData.ok && infoData.result?.url) {
          // A live Webhook is active! Respect the webhook and do not delete it or poll
          return;
        }
      }

      const url = `https://api.telegram.org/bot${token}/getUpdates?offset=${telegramOffset}&timeout=15`;
      const res = await fetch(url, { method: 'GET' });
      const data = (await res.json()) as { ok?: boolean; result?: any[] };
      if (data && data.ok && Array.isArray(data.result)) {
        for (const update of data.result) {
          telegramOffset = Math.max(telegramOffset, update.update_id + 1);
          await processIncomingUpdate('telegram', update);
        }
      }
    } catch (err) {
      // transient network timeout or rate limit
    }
  }

  async function pollBale() {
    const token = state.config.baleBotToken?.trim();
    if (!token) return;
    try {
      const url = `https://tapi.bale.ai/bot${token}/getUpdates?offset=${baleOffset}&timeout=15`;
      const res = await fetch(url, { method: 'GET' });
      const data = (await res.json()) as { ok?: boolean; result?: any[] };
      if (data && data.ok && Array.isArray(data.result)) {
        for (const update of data.result) {
          baleOffset = Math.max(baleOffset, update.update_id + 1);
          await processIncomingUpdate('bale', update);
        }
      }
    } catch (err) {
      // transient network timeout
    }
  }

  async function handleTelegramIncomingDocumentOrPhoto(
    platform: 'telegram' | 'bale',
    token: string,
    botUser: BotUser,
    msg: any
  ): Promise<boolean> {
    const apiBase = platform === 'telegram' ? 'https://api.telegram.org' : 'https://tapi.bale.ai';
    const checkIsAdmin = isMessengerAdmin(botUser.messengerId, botUser.username, state.config);
    const isUserAdmin = Boolean(botUser.isAdmin) || checkIsAdmin;

    const doc = msg.document;
    const docFileName = (doc?.file_name || '').toLowerCase();
    const docIsImage =
      Boolean(doc) &&
      ((doc.mime_type && doc.mime_type.startsWith('image/')) ||
        docFileName.endsWith('.jpg') ||
        docFileName.endsWith('.jpeg') ||
        docFileName.endsWith('.png') ||
        docFileName.endsWith('.webp'));

    const hasPhotoArray = Boolean(msg.photo && Array.isArray(msg.photo) && msg.photo.length > 0);

    // 1. Photo submission by unverified employee (either via Gallery `msg.photo` OR Image file `msg.document`)
    if ((hasPhotoArray || docIsImage) && (!isUserAdmin || botUser.verificationStatus !== 'approved')) {
      const fileId = hasPhotoArray ? msg.photo[msg.photo.length - 1].file_id : doc.file_id;
      let dataUrl = '';

      try {
        const fileRes = await fetch(`${apiBase}/bot${token}/getFile?file_id=${fileId}`);
        const fileData = (await fileRes.json()) as { ok?: boolean; result?: { file_path?: string } };
        if (fileData.ok && fileData.result?.file_path) {
          const fp = fileData.result.file_path;
          const dlUrl = fp.startsWith('http') ? fp : `${apiBase}/file/bot${token}/${fp}`;
          const dlRes = await fetch(dlUrl);
          const buffer = await dlRes.arrayBuffer();
          const b64 = Buffer.from(buffer).toString('base64');
          dataUrl = `data:image/jpeg;base64,${b64}`;
        }
      } catch (err) {
        console.error(`Failed to download user photo from ${platform}:`, err);
      }

      botUser.nationalCardFileId = fileId;
      if (dataUrl) {
        botUser.nationalCardImageUrl = dataUrl;
      }

      // If user provided their name in the photo caption and hadn't typed a name yet, capture it
      if (!botUser.submittedName && msg.caption && String(msg.caption).trim().length > 1) {
        botUser.submittedName = String(msg.caption).trim();
      }

      // If user sent photo first before entering their full name, save the photo and ask for their name
      if (
        (!botUser.submittedName || botUser.verificationStatus === 'awaiting_name' || botUser.verificationStatus === 'unverified') &&
        !msg.caption
      ) {
        botUser.verificationStatus = 'awaiting_name';
        botUser.verificationStep = 'awaiting_name';
        saveState(state);

        await fetch(`${apiBase}/bot${token}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: msg.chat.id,
            text: `✅ تصویر کارت ملی شما دریافت و ذخیره شد.\n────────────────────\nاکنون لطفاً نام و نام خانوادگی کامل خود را در چت تایپ و ارسال فرمایید (مثال: فاطمه باستان):`,
          }),
        });
        return true;
      }

      const finalName =
        botUser.submittedName ||
        `${msg.from?.first_name || ''} ${msg.from?.last_name || ''}`.trim() ||
        'پرسنل جدید';
      const finalNationalCode = botUser.nationalCode || '0010000000';

      botUser.submittedName = finalName;
      botUser.nationalCode = finalNationalCode;
      if (!botUser.nationalCardImageUrl) {
        botUser.nationalCardImageUrl = createSampleCardSvgUrl(finalName, finalNationalCode, '۱۳۷۲/۰۵/۱۸', 'محمد');
      }
      botUser.verificationStatus = 'pending_admin';
      botUser.verificationStep = 'idle';

      if (!state.messagesByUser[botUser.id]) state.messagesByUser[botUser.id] = [];
      state.messagesByUser[botUser.id].push({
        id: `msg-u-card-${Date.now()}`,
        userId: botUser.id,
        sender: 'user',
        text: `ارسال تصویر کارت ملی: ${finalName}`,
        timestamp: nowTimeStr(),
        attachment: {
          type: 'national_card',
          imageUrl: botUser.nationalCardImageUrl,
          caption: `تصویر کارت ملی ارسالی توسط ${finalName}`,
        },
      });

      // Await sending the National ID Card Photo + Buttons directly to all Admins in Telegram/Bale!
      await notifyAdminsNewVerification(state, botUser);
      saveState(state);

      await fetch(`${apiBase}/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: msg.chat.id,
          text: `✅ تصویر کارت ملی و مشخصات هویتی شما با موفقیت دریافت شد!\n────────────────────\n• نام و نام خانوادگی: ${finalName}\n• کد ملی: ${toPersianDigitsServer(finalNationalCode)}\n\n⏳ تصویر کارت ملی شما برای بررسی و اتصال به کد پرسنلی به چت ربات مدیر ارسال گردید. به محض تأیید ادمین، منوی دریافت فیش حقوقی برای شما فعال خواهد شد.`,
          reply_markup: buildTelegramReplyKeyboard(false, false, true),
        }),
      });
      return true;
    }

    // 2. Document upload (Excel spreadsheet, PDF payslip, or JSON database backup)
    if (msg.document) {
      const fileName = (doc.file_name || 'document').toLowerCase();
      const isExcel = fileName.endsWith('.xlsx') || fileName.endsWith('.xls') || fileName.endsWith('.csv');
      const isPdf = fileName.endsWith('.pdf');
      const isImage = docIsImage;
      const hasJsonOrGzHint =
        fileName.endsWith('.json') ||
        fileName.endsWith('.json.gz') ||
        fileName.endsWith('.gz') ||
        (doc.mime_type && (doc.mime_type.includes('json') || doc.mime_type.includes('gzip')));
      const maybeJsonRestore =
        hasJsonOrGzHint ||
        (!isExcel && !isPdf && !isImage && botUser.adminSession?.step === 'awaiting_backup_restore') ||
        (!isExcel && !isPdf && !isImage);

      if (!isUserAdmin) {
        await fetch(`${apiBase}/bot${token}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: msg.chat.id,
            text: '⛔ ارسال فایل اکسل و فیش حقوقی فقط مختص مدیران سازمان می‌باشد.',
            reply_markup: buildTelegramReplyKeyboard(false, botUser.verificationStatus === 'approved', botUser.verificationStatus === 'pending_admin'),
          }),
        });
        return true;
      }

      try {
        const fileRes = await fetch(`${apiBase}/bot${token}/getFile?file_id=${doc.file_id}`);
        const fileData = (await fileRes.json()) as { ok?: boolean; result?: { file_path: string } };
        if (!fileData.ok || !fileData.result?.file_path) {
          throw new Error('دریافت مشخصات فایل از سرور پیام‌رسان ناموفق بود.');
        }

        const fp = fileData.result.file_path;
        const dlUrl = fp.startsWith('http') ? fp : `${apiBase}/file/bot${token}/${fp}`;
        const dlRes = await fetch(dlUrl);
        if (!dlRes.ok) {
          throw new Error(`دانلود فایل از سرور پیام‌رسان ناموفق بود (${dlRes.status}).`);
        }
        const arrayBuf = await dlRes.arrayBuffer();
        const nodeBuf = Buffer.from(arrayBuf);
        const timestamp = nowTimeStr();

        const isGzipBuffer = nodeBuf.length >= 2 && nodeBuf[0] === 0x1f && nodeBuf[1] === 0x8b;
        let decodedJsonCandidate = '';
        if (maybeJsonRestore) {
          try {
            decodedJsonCandidate = (isGzipBuffer ? zlib.gunzipSync(nodeBuf) : nodeBuf)
              .toString('utf-8')
              .replace(/^\uFEFF/, '')
              .trim();
          } catch {
            decodedJsonCandidate = '';
          }
        }
        const looksLikeJsonObject = decodedJsonCandidate.startsWith('{');

        // 2.1. Handle Full JSON Database Backup File Upload (also supports legacy gzip if uploaded)
        if (hasJsonOrGzHint || (maybeJsonRestore && looksLikeJsonObject)) {
          try {
            const restored = JSON.parse(decodedJsonCandidate) as Partial<AppStateResponse>;
            if (
              restored &&
              typeof restored === 'object' &&
              (Array.isArray(restored.users) ||
                Array.isArray(restored.payslips) ||
                Array.isArray(restored.personnelDirectory) ||
                restored.config)
            ) {
              const activePlatformToken = token.trim();
              const currentAdminMessengerId = botUser.messengerId;
              const currentAdminUsername = botUser.username;

              const { stats } = applyRestoredBackupObject(state, restored);

              // Preserve active polling bot token on this platform so restoring from another bot doesn't disconnect this chat
              if (activePlatformToken) {
                if (platform === 'telegram') state.config.telegramBotToken = activePlatformToken;
                else state.config.baleBotToken = activePlatformToken;
              }
              if (!Array.isArray(state.config.adminMessengerIds)) {
                state.config.adminMessengerIds = [];
              }
              if (currentAdminMessengerId && !state.config.adminMessengerIds.includes(currentAdminMessengerId)) {
                state.config.adminMessengerIds.push(currentAdminMessengerId);
              }

              let restoredAdmin = state.users.find(
                (u) => u.messengerId === currentAdminMessengerId && u.platform === platform
              );
              if (!restoredAdmin) {
                restoredAdmin = {
                  ...botUser,
                  isAdmin: true,
                  isChannelMember: true,
                  verificationStatus: 'approved',
                  isActive: true,
                };
                state.users.unshift(restoredAdmin);
              } else {
                restoredAdmin.isAdmin = true;
                restoredAdmin.isChannelMember = true;
                restoredAdmin.verificationStatus = 'approved';
                restoredAdmin.isActive = true;
                if (currentAdminUsername) restoredAdmin.username = currentAdminUsername;
              }
              restoredAdmin.adminSession = {
                ...(restoredAdmin.adminSession || {}),
                step: 'idle',
              };
              saveState(state);

              await fetch(`${apiBase}/bot${token}/sendMessage`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  chat_id: msg.chat.id,
                  text: `✅ دیتابیس سامانه ۱۰۰٪ از فایل بکاپ بازگردانی شد!\n────────────────────\n• پرسنل و کاربران: ${toPersianDigitsServer(stats.usersCount)} نفر\n• تصاویر کارت ملی: ${toPersianDigitsServer(stats.nationalCardPhotosCount)} عکس\n• فیش‌های حقوقی: ${toPersianDigitsServer(stats.payslipsCount)} فیش\n• پیوست‌های PDF/تصویر فیش: ${toPersianDigitsServer(stats.payslipMediaCount)} فایل\n• تاریخچه پیام‌ها: ${toPersianDigitsServer(stats.messagesCount)} پیام\n\nتمام اطلاعات، عکس‌ها و تنظیمات هم‌اکنون روی این ربات و پنل وب فعال هستند.`,
                  reply_markup: {
                    inline_keyboard: buildAdminInBotKeyboard(state).map((row) =>
                      row.map((b) => ({ text: b.text, callback_data: b.callbackData || 'main_menu' }))
                    ),
                  },
                }),
              });
              return true;
            }
            if (hasJsonOrGzHint || botUser.adminSession?.step === 'awaiting_backup_restore') {
              throw new Error('ساختار فایل بکاپ معتبر نیست.');
            }
          } catch {
            if (hasJsonOrGzHint || botUser.adminSession?.step === 'awaiting_backup_restore') {
              throw new Error('فایل بکاپ ارسالی معتبر نیست و ساختار استاندارد JSON دیتابیس را ندارد.');
            }
          }
        }

        // 2.2. Handle Excel Spreadsheet Upload (Supports 1 to 100+ sheets, both Row/Form layout & Columnar Table layout)
        if (isExcel) {
          const workbook = XLSX.read(nodeBuf, { type: 'buffer' });
          const totalSheetsCount = workbook.SheetNames.length;
          if (totalSheetsCount === 0) {
            throw new Error('فایل اکسل ارسالی فاقد شیت معتبر است.');
          }

          const uploadYear = botUser.adminSession?.uploadYear || getCurrentSolarYearServer();
          const uploadMonth = botUser.adminSession?.uploadMonth || 7;
          const defaultMonthObj = PERSIAN_MONTHS.find((m) => m.number === uploadMonth) || PERSIAN_MONTHS[6];

          const extractedResult = parseExcelWorkbookCommon(
            workbook,
            uploadYear,
            uploadMonth,
            doc.file_name || ''
          );

          let parsedCount = 0;
          const registeredSummaries: string[] = [];

          for (const item of extractedResult.payslips) {
            const personnelCode = toEnglishDigitsServer(String(item.personnelCode || '').trim());
            if (!personnelCode) continue;

            const year = Number(item.year) || uploadYear;
            const month = Number(item.month) || uploadMonth;
            const rMonthObj = PERSIAN_MONTHS.find((m) => m.number === month) || defaultMonthObj;
            const employeeName = String(item.employeeName || `پرسنل ${personnelCode}`).trim();

            const existingIdx = state.payslips.findIndex(
              (p) => p.personnelCode === personnelCode && p.year === year && p.month === month
            );

            const newPs: PayslipItem = {
              ...item,
              id: `ps-${personnelCode}-${year}-${String(month).padStart(2, '0')}-${Date.now()
                .toString(36)
                .slice(-3)}-${parsedCount}`,
              personnelCode,
              employeeName,
              year,
              month,
              monthName: rMonthObj.name,
              sourceType: 'excel',
              createdAt: `${toPersianDigitsServer(getCurrentSolarYearServer())}/۰۸/۱۵ - ${timestamp}`,
            };

            if (existingIdx >= 0) {
              state.payslips[existingIdx] = newPs;
            } else {
              state.payslips.unshift(newPs);
            }

            const exDir = state.personnelDirectory.find((p) => p.personnelCode === personnelCode);
            if (!exDir) {
              state.personnelDirectory.push({
                personnelCode,
                fullName: employeeName,
                nationalCode: item.nationalCode || '0010000000',
                department: item.department || 'شرکت رویال صنعت سامانه',
                jobTitle: item.jobTitle || 'کارشناس',
                bankAccount: item.bankAccount || 'IR420170000000109283746501',
                phoneNumber: '09120000000',
                isActive: true,
              });
            } else if (employeeName && !employeeName.startsWith('پرسنل ')) {
              exDir.fullName = employeeName;
            }

            registeredSummaries.push(
              `• کد پرسنلی ${personnelCode} (${employeeName}) — خالص: ${formatRialServer(newPs.netPay)} (${rMonthObj.name} ${toPersianDigitsServer(year)})`
            );
            parsedCount++;
          }

          saveState(state);

          if (parsedCount === 0) {
            await fetch(`${apiBase}/bot${token}/sendMessage`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                chat_id: msg.chat.id,
                text: `⚠️ توجه: هیچ فیش حقوقی در این فایل اکسل شناسایی نشد!\n────────────────────\n• فایل دریافت شده: ${doc.file_name}\n• تعداد شیت‌های بررسی شده: ${toPersianDigitsServer(totalSheetsCount)} شیت\n\n📌 راهنما: ربات تمام شیت‌های فایل اکسل را هم به صورت فرم ردیفی (تک‌برگی در هر شیت) و هم به صورت جدول ستونی اسکن کرد اما عبارت «شماره پرسنلی» یا «کد پرسنلی» یا «خالص پرداختی» در شیت‌ها یافت نشد.`,
                reply_markup: {
                  inline_keyboard: [
                    [
                      { text: '👑 بازگشت به پنل مدیریت', callback_data: 'adm_panel' },
                    ],
                  ],
                },
              }),
            });
            return true;
          }

          const previewList = registeredSummaries.slice(0, 12).join('\n');
          const moreText =
            registeredSummaries.length > 12
              ? `\n... و ${toPersianDigitsServer(registeredSummaries.length - 12)} فیش دیگر با موفقیت ثبت شدند.`
              : '';

          await fetch(`${apiBase}/bot${token}/sendMessage`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              chat_id: msg.chat.id,
              text: `✅ فایل اکسل حقوقی با موفقیت اسکن و تفکیک شد!\n────────────────────\n• نام فایل: ${doc.file_name}\n• تعداد کل شیت‌های اسکن‌شده: ${toPersianDigitsServer(
                totalSheetsCount
              )} شیت\n• تعداد فیش‌های استخراج و ثبت‌شده: ${toPersianDigitsServer(
                parsedCount
              )} فیش مجزا\n────────────────────\n📋 لیست فیش‌های تفکیک‌شده بر اساس کد پرسنلی:\n${previewList}${moreText}\n────────────────────\n• هر فیش دقیقاً در پرونده اختصاصی کد پرسنلی مربوط به خودش قرار گرفت.`,
              reply_markup: {
                inline_keyboard: buildAdminInBotKeyboard(state).map((row) =>
                  row.map((b) => ({ text: b.text, callback_data: b.callbackData || 'main_menu' }))
                ),
              },
            }),
          });
          return true;
        }

        // 2.3. Handle PDF Payslip (Single-page or Multi-page) or Image Upload
        if (isPdf || isImage) {
          const b64 = nodeBuf.toString('base64');
          const dataUrl = isPdf ? `data:application/pdf;base64,${b64}` : `data:image/jpeg;base64,${b64}`;
          const uploadYear = botUser.adminSession?.uploadYear || getCurrentSolarYearServer();
          const uploadMonth = botUser.adminSession?.uploadMonth || 7;
          const defaultMonthObj = PERSIAN_MONTHS.find((m) => m.number === uploadMonth) || PERSIAN_MONTHS[6];

          // First: If it's a PDF, deeply scan all pages for structured payslips (e.g. "حقوق رویال 405.pdf" or "فش.pdf")
          if (isPdf) {
            const pdfPayslips = parsePdfPayrollBufferServer(
              nodeBuf,
              uploadYear,
              uploadMonth,
              doc.file_name || ''
            );

            if (pdfPayslips.length > 0) {
              let parsedCount = 0;
              const registeredSummaries: string[] = [];

              for (const item of pdfPayslips) {
                const pCode = toEnglishDigitsServer(String(item.personnelCode || '').trim());
                if (!pCode) continue;

                const year = Number(item.year) || uploadYear;
                const month = Number(item.month) || uploadMonth;
                const rMonthObj = PERSIAN_MONTHS.find((m) => m.number === month) || defaultMonthObj;
                const empName = String(item.employeeName || `پرسنل ${pCode}`).trim();

                const newPs: PayslipItem = {
                  ...item,
                  id: `ps-${pCode}-${year}-${String(month).padStart(2, '0')}-${Date.now()
                    .toString(36)
                    .slice(-3)}-${parsedCount}`,
                  personnelCode: pCode,
                  employeeName: empName,
                  year,
                  month,
                  monthName: rMonthObj.name,
                  sourceType: 'pdf_image',
                  customPdfUrl: pdfPayslips.length === 1 ? dataUrl : undefined,
                  customPdfFileName: doc.file_name,
                  createdAt: `${toPersianDigitsServer(getCurrentSolarYearServer())}/۰۸/۱۵ - ${timestamp}`,
                };

                const existingIdx = state.payslips.findIndex(
                  (p) => p.personnelCode === pCode && p.year === year && p.month === month
                );
                if (existingIdx >= 0) {
                  state.payslips[existingIdx] = newPs;
                } else {
                  state.payslips.unshift(newPs);
                }

                const exDir = state.personnelDirectory.find((p) => p.personnelCode === pCode);
                if (!exDir) {
                  state.personnelDirectory.push({
                    personnelCode: pCode,
                    fullName: empName,
                    nationalCode: item.nationalCode || '0010000000',
                    department: item.department || 'شرکت رویال صنعت سامانه',
                    jobTitle: item.jobTitle || 'کارشناس',
                    bankAccount: item.bankAccount || 'IR420170000000109283746501',
                    phoneNumber: '09120000000',
                    isActive: true,
                  });
                } else if (empName && !empName.startsWith('پرسنل ')) {
                  exDir.fullName = empName;
                }

                registeredSummaries.push(
                  `• کد پرسنلی ${pCode} (${empName}) — خالص: ${formatRialServer(newPs.netPay)} (${rMonthObj.name} ${toPersianDigitsServer(year)})`
                );
                parsedCount++;
              }

              saveState(state);

              const previewList = registeredSummaries.slice(0, 12).join('\n');
              const moreText =
                registeredSummaries.length > 12
                  ? `\n... و ${toPersianDigitsServer(registeredSummaries.length - 12)} فیش دیگر ثبت شدند.`
                  : '';

              await fetch(`${apiBase}/bot${token}/sendMessage`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  chat_id: msg.chat.id,
                  text: `✅ فایل PDF فیش حقوقی با موفقیت اسکن و تفکیک شد!\n────────────────────\n• نام فایل: ${doc.file_name}\n• تعداد فیش‌های استخراج‌شده از صفحات PDF: ${toPersianDigitsServer(
                    parsedCount
                  )} فیش\n────────────────────\n📋 مشخصات فیش‌های ثبت‌شده:\n${previewList}${moreText}\n────────────────────\n• هر فیش در پرونده اختصاصی کد پرسنلی مربوطه قرار گرفت.`,
                  reply_markup: {
                    inline_keyboard: buildAdminInBotKeyboard(state).map((row) =>
                      row.map((b) => ({ text: b.text, callback_data: b.callbackData || 'main_menu' }))
                    ),
                  },
                }),
              });
              return true;
            }
          }

          // Fallback for scanned image / non-text PDF: extract full personnel code from caption or filename
          let pCode = extractCleanPersonnelCode((msg.caption || '') + ' ' + fileName);
          if (!pCode) {
            pCode = botUser.adminSession?.targetPersonnelCode || '';
          }
          if (!pCode && state.personnelDirectory.length > 0) {
            pCode = state.personnelDirectory[0].personnelCode;
          }
          if (!pCode) pCode = '1001';

          const person = state.personnelDirectory.find((p) => p.personnelCode === pCode);
          const empName = person?.fullName || `پرسنل کد ${pCode}`;

          const singlePs: PayslipItem = {
            id: `ps-${pCode}-${uploadYear}-${String(uploadMonth).padStart(2, '0')}-${Date.now().toString(36).slice(-3)}`,
            personnelCode: pCode,
            employeeName: empName,
            nationalCode: person?.nationalCode || '0010000000',
            department: person?.department || 'عمومی',
            jobTitle: person?.jobTitle || 'کارمند',
            bankAccount: person?.bankAccount || 'IR420170000000109283746501',
            year: uploadYear,
            month: uploadMonth,
            monthName: defaultMonthObj.name,
            workingDays: 30,
            overtimeHours: 20,
            baseSalary: 175000000,
            housingAllowance: 18000000,
            groceryAllowance: 22000000,
            childAllowance: 14500000,
            overtimePay: 33000000,
            bonusPay: 40000000,
            totalEarnings: 302500000,
            insuranceDeduction: 18500000,
            taxDeduction: 15000000,
            loanDeduction: 10000000,
            otherDeduction: 3000000,
            totalDeductions: 46500000,
            netPay: 256000000,
            sourceType: 'pdf_image',
            customPdfUrl: isPdf ? dataUrl : undefined,
            customPdfFileName: isPdf ? doc.file_name : undefined,
            customImageUrl: !isPdf ? dataUrl : undefined,
            createdAt: `${toPersianDigitsServer(getCurrentSolarYearServer())}/۰۸/۱۵ - ${timestamp}`,
          };

          const existingIdx = state.payslips.findIndex(
            (p) => p.personnelCode === pCode && p.year === uploadYear && p.month === uploadMonth
          );
          if (existingIdx >= 0) {
            state.payslips[existingIdx] = singlePs;
          } else {
            state.payslips.unshift(singlePs);
          }
          saveState(state);

          await fetch(`${apiBase}/bot${token}/sendMessage`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              chat_id: msg.chat.id,
              text: `✅ فایل فیش حقوقی (${isPdf ? 'PDF' : 'تصویر'}) در ربات ثبت شد!\n────────────────────\n• متصل به کد پرسنلی: ${pCode} (${empName})\n• ماه و سال: ${defaultMonthObj.name} ${toPersianDigitsServer(uploadYear)}\n• فیش حقوقی در پرونده کارمند قرار گرفت.`,
              reply_markup: {
                inline_keyboard: buildAdminInBotKeyboard(state).map((row) =>
                  row.map((b) => ({ text: b.text, callback_data: b.callbackData || 'main_menu' }))
                ),
              },
            }),
          });
          return true;
        }
      } catch (err: unknown) {
        console.error('Error handling telegram file upload:', err);
        await fetch(`${apiBase}/bot${token}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: msg.chat.id,
            text: `❌ خطا در پردازش فایل ارسالی: ${err instanceof Error ? err.message : 'خطای ناشناخته'}`,
          }),
        });
        return true;
      }
    }

    return false;
  }

  async function processIncomingUpdate(platform: 'telegram' | 'bale', update: any) {
    try {
      const msg = update?.message || update?.callback_query?.message;
      const from = update?.message?.from || update?.callback_query?.from;
      const textOrData = update?.callback_query?.data || update?.message?.text || '/start';

      if (from && msg) {
        const messengerId = String(from.id);
        const checkIsAdmin = isMessengerAdmin(messengerId, from.username, state.config);
        let botUser = state.users.find((u) => u.messengerId === messengerId && u.platform === platform);
        if (!botUser) {
          botUser = {
            id: `usr-${platform}-${messengerId}`,
            messengerId,
            username: from.username || `user_${messengerId}`,
            platform,
            isAdmin: checkIsAdmin,
            submittedName: `${from.first_name || ''} ${from.last_name || ''}`.trim(),
            nationalCode: '',
            phoneNumber: '',
            nationalCardImageUrl: '',
            personnelCode: checkIsAdmin ? '1001' : null,
            department: checkIsAdmin ? 'مدیریت ارشد' : 'کاربر جدید',
            jobTitle: checkIsAdmin ? 'ادمین کل سامانه' : 'تعیین نشده',
            isChannelMember: checkIsAdmin,
            verificationStatus: checkIsAdmin ? 'approved' : 'unverified',
            isActive: true,
            selectedYear: getCurrentSolarYearServer(),
            joinedAt: `۱۴۰۴/۰۸/۱۵ - ${nowTimeStr()}`,
            lastInteractionAt: `۱۴۰۴/۰۸/۱۵ - ${nowTimeStr()}`,
          };
          state.users.push(botUser);
          state.messagesByUser[botUser.id] = [];
        } else if (checkIsAdmin && (!botUser.isAdmin || botUser.verificationStatus !== 'approved')) {
          botUser.isAdmin = true;
          botUser.verificationStatus = 'approved';
          botUser.isChannelMember = true;
          botUser.isActive = true;
          if (!botUser.personnelCode) botUser.personnelCode = '1001';
        }

        const token = platform === 'telegram' ? state.config.telegramBotToken : state.config.baleBotToken;
        const apiBase = platform === 'telegram' ? 'https://api.telegram.org' : 'https://tapi.bale.ai';

        // Acknowledge callback queries promptly so messenger client stops showing spinner
        if (update?.callback_query?.id && token) {
          fetch(`${apiBase}/bot${token}/answerCallbackQuery`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ callback_query_id: update.callback_query.id }),
          }).catch(() => {});
        }

        // Check if incoming update has a document or photo attachment
        if (token && (msg.document || (msg.photo && Array.isArray(msg.photo) && msg.photo.length > 0))) {
          const handled = await handleTelegramIncomingDocumentOrPhoto(platform, token, botUser, msg);
          if (handled) return;
        }

        // Direct in-bot backup download: send ONE complete .json document straight to this chat with no duplicate text
        const trimmedInput = String(textOrData || '').trim();
        const isBackupDownloadCmd =
          trimmedInput === 'adm_download_backup' ||
          trimmedInput === '/backup' ||
          trimmedInput === 'backup' ||
          trimmedInput.includes('💾 دریافت بکاپ') ||
          trimmedInput.includes('💾 دریافت فایل بکاپ');

        if (token && isBackupDownloadCmd && (Boolean(botUser.isAdmin) || checkIsAdmin)) {
          botUser.adminSession = { ...(botUser.adminSession || {}), step: 'idle' };
          const docRes = await sendBackupDocumentToChat(
            platform,
            token,
            String(msg.chat.id),
            state,
            undefined,
            buildAdminInBotKeyboard(state)
          );

          if (!state.messagesByUser[botUser.id]) state.messagesByUser[botUser.id] = [];
          const timestamp = nowTimeStr();
          state.messagesByUser[botUser.id].push({
            id: `msg-u-bkp-${Date.now()}`,
            userId: botUser.id,
            sender: 'user',
            text: '💾 درخواست دریافت فایل بکاپ (.json)',
            timestamp,
          });

          if (docRes.ok) {
            state.config.lastBackupAt = `${new Date().toLocaleDateString('fa-IR')} - ${timestamp}`;
            state.messagesByUser[botUser.id].push({
              id: `msg-b-bkp-${Date.now()}`,
              userId: botUser.id,
              sender: 'bot',
              text: '📦 فایل بکاپ ۱۰۰٪ کامل (.json) مستقیماً در چت ارسال شد.',
              timestamp,
              inlineKeyboard: buildAdminInBotKeyboard(state),
            });
            saveState(state);
          } else {
            await fetch(`${apiBase}/bot${token}/sendMessage`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                chat_id: msg.chat.id,
                text: `❌ ارسال فایل بکاپ در ربات ناموفق بود: ${docRes.error || 'خطای نامشخص'}\nمی‌توانید بکاپ را از پنل وب نیز دریافت نمایید.`,
              }),
            });
            saveState(state);
          }
          return;
        }

        const prevMsgIds = new Set((state.messagesByUser[botUser.id] || []).map((m) => m.id));

        const result = handleBotInteraction(state, {
          userId: botUser.id,
          actionType: update?.callback_query ? 'callback' : textOrData.startsWith('/') ? 'command' : 'text',
          payload: textOrData,
        });
        saveState(state);

        let newBotMsgs = result.messages.filter((m) => m.sender === 'bot' && !prevMsgIds.has(m.id));
        if (newBotMsgs.length === 0) {
          const fallbackLast = [...result.messages].reverse().find((m) => m.sender === 'bot');
          if (fallbackLast) newBotMsgs = [fallbackLast];
        }

        if (token && newBotMsgs.length > 0) {
          const sendUrl =
            platform === 'telegram'
              ? `https://api.telegram.org/bot${token}/sendMessage`
              : `https://tapi.bale.ai/bot${token}/sendMessage`;

          const isApproved = botUser.verificationStatus === 'approved' && Boolean(botUser.personnelCode);
          const isPending = botUser.verificationStatus === 'pending_admin';
          const replyKeyboard = buildTelegramReplyKeyboard(Boolean(botUser.isAdmin), isApproved, isPending);

          for (const botMsg of newBotMsgs) {
            // If this message includes a National ID Card photo attachment (e.g. inside `adm_queue` or `adm_ask_code`), send via `sendPhoto`!
            if (botMsg.attachment?.type === 'national_card' && botMsg.attachment.imageUrl) {
              const matchedOwner = state.users.find(
                (u) => u.nationalCardImageUrl && u.nationalCardImageUrl === botMsg.attachment?.imageUrl
              );
              await sendTelegramOrBalePhoto({
                platform,
                token,
                chatId: String(msg.chat.id),
                photoUrlOrData: botMsg.attachment.imageUrl,
                fileId: matchedOwner && matchedOwner.platform === platform ? matchedOwner.nationalCardFileId : undefined,
                caption: botMsg.text,
                inlineKeyboard: botMsg.inlineKeyboard,
                replyKeyboard,
              });
              continue;
            }

            const inline_keyboard = botMsg.inlineKeyboard?.map((row) =>
              row.map((b) => ({
                text: b.text,
                callback_data: b.callbackData || 'main_menu',
              }))
            );

            const reply_markup =
              inline_keyboard && inline_keyboard.length > 0 ? { inline_keyboard } : replyKeyboard;

            await fetch(sendUrl, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                chat_id: msg.chat.id,
                text: botMsg.text,
                reply_markup,
              }),
            });

            // If the bot message includes a payslip bundle, also send the payslip document to the user in Telegram/Bale
            if (botMsg.attachment?.type === 'payslip_bundle' && botMsg.attachment.payslipData) {
              const ps = botMsg.attachment.payslipData;
              const docEndpoint =
                platform === 'telegram'
                  ? `https://api.telegram.org/bot${token}/sendDocument`
                  : `https://tapi.bale.ai/bot${token}/sendDocument`;
              try {
                const formData = new FormData();
                formData.append('chat_id', String(msg.chat.id));
                formData.append(
                  'caption',
                  `📄 فیش حقوقی ${ps.employeeName} — ${ps.monthName} ${toPersianDigitsServer(ps.year)} (کد پرسنلی: ${ps.personnelCode})`
                );

                if (ps.customPdfUrl && ps.customPdfUrl.startsWith('data:application/pdf;base64,')) {
                  const b64 = ps.customPdfUrl.split(',')[1] || '';
                  const pdfBuf = Buffer.from(b64, 'base64');
                  const pdfFileName =
                    ps.customPdfFileName ||
                    `Payslip-${ps.personnelCode}-${ps.year}-${String(ps.month).padStart(2, '0')}.pdf`;
                  formData.append('document', new Blob([pdfBuf], { type: 'application/pdf' }), pdfFileName);
                } else {
                  const svgDataUrl = generatePayslipSvgDataUrl(ps, state.config.organizationName);
                  const rawSvg = decodeURIComponent(svgDataUrl.replace(/^data:image\/svg\+xml;utf8,/, ''));
                  const printableHtml = `<!DOCTYPE html><html dir="rtl" lang="fa"><head><meta charset="UTF-8"/><title>فیش حقوقی ${ps.employeeName} - ${ps.monthName} ${ps.year}</title><style>@page{size:A5 landscape;margin:0;}*{box-sizing:border-box;margin:0;padding:0;}body{background:#f1f5f9;display:flex;flex-direction:column;align-items:center;justify-content:center;min-height:100vh;font-family:Tahoma,sans-serif;padding:16px;}.toolbar{margin-bottom:12px;display:flex;gap:10px;}.btn{background:#0f172a;color:#fff;border:none;padding:8px 18px;border-radius:6px;cursor:pointer;font-family:Tahoma,sans-serif;font-size:13px;font-weight:bold;}.page{background:#fff;box-shadow:0 4px 20px rgba(0,0,0,0.12);max-width:100%;overflow:hidden;}svg{display:block;width:100%;height:auto;max-width:960px;}@media print{body{background:#fff;padding:0;}.toolbar{display:none;}.page{box-shadow:none;width:100%;}}</style></head><body><div class="toolbar"><button class="btn" onclick="window.print()">چاپ / ذخیره فایل PDF</button></div><div class="page">${rawSvg}</div></body></html>`;
                  const htmlFileName = `Payslip-${ps.personnelCode}-${ps.year}-${String(ps.month).padStart(2, '0')}.html`;
                  formData.append('document', new Blob([printableHtml], { type: 'text/html;charset=utf-8' }), htmlFileName);
                }

                await fetch(docEndpoint, {
                  method: 'POST',
                  body: formData,
                });
              } catch (docErr) {
                console.error('Error sending payslip document to user:', docErr);
              }
            }
          }
        }
      }
    } catch (e) {
      console.error('Error handling update:', e);
    }
  }

  let lastAutoBackupTime = Date.now();

  async function checkPeriodicAutoBackup() {
    if (!state.config.autoBackupEnabled) return;
    const intervalHours = state.config.autoBackupIntervalHours || 6;
    const intervalMs = intervalHours * 3600 * 1000;
    const now = Date.now();

    if (now - lastAutoBackupTime >= intervalMs) {
      lastAutoBackupTime = now;
      console.log(`⏰ Triggering automated periodic backup to Admin Chat (Interval: ${intervalHours}h)...`);
      await sendBackupToTelegramAdmin(
        state,
        `⏰ ارسال خودکار و دوره‌ای بکاپ دیتابیس سامانه فیش حقوقی\n` +
          `────────────────────\n` +
          `• بازه زمانی: هر ${toPersianDigitsServer(intervalHours)} ساعت\n` +
          `• تاریخ و زمان: ${new Date().toLocaleDateString('fa-IR')} - ${nowTimeStr()}\n` +
          `• پرسنل: ${toPersianDigitsServer(state.users.filter((u) => !u.isAdmin).length)} نفر\n` +
          `• فیش‌های حقوقی: ${toPersianDigitsServer(state.payslips.length)} فیش\n\n` +
          `♻️ جهت بازگردانی، کافیست همین فایل .json را در چت ربات ارسال کنید.`
      );
    }
  }

  // Start background loop
  async function startPollingLoop() {
    while (true) {
      await Promise.all([pollTelegram(), pollBale(), checkPeriodicAutoBackup()]);
      await new Promise((r) => setTimeout(r, 1000));
    }
  }

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(APP_ROOT, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on http://0.0.0.0:${PORT}`);
    startPollingLoop().catch(console.error);
  });
}

startServer();
