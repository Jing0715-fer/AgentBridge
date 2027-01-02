const CRON_ALIASES: Record<string, string> = {
  '@hourly': '0 * * * *',
  '@daily': '0 0 * * *',
  '@weekly': '0 0 * * 0',
};

interface ParsedField {
  values: Set<number>;
  isWildcard: boolean;
}

interface ParsedCron {
  minute: ParsedField;
  hour: ParsedField;
  dom: ParsedField;
  month: ParsedField;
  dow: ParsedField;
}

function parseField(raw: string, min: number, max: number, allowSevenAsZero = false): ParsedField {
  const token = raw.trim();
  if (!token) throw new Error('Cron 字段不能为空');
  const isWildcard = token === '*';
  const values = new Set<number>();

  const norm = (n: number): number => (allowSevenAsZero && n === 7 ? 0 : n);

  for (const part of token.split(',')) {
    const seg = part.trim();
    if (!seg) throw new Error(`无效 Cron 片段: "${raw}"`);

    const slashIdx = seg.indexOf('/');
    const base = slashIdx >= 0 ? seg.slice(0, slashIdx) : seg;
    const stepStr = slashIdx >= 0 ? seg.slice(slashIdx + 1) : '';
    let step = 1;
    if (slashIdx >= 0) {
      if (!/^\d+$/.test(stepStr)) throw new Error(`无效步长: "${seg}"`);
      step = Number(stepStr);
      if (step < 1 || step > max - min + 1) throw new Error(`步长越界: "${seg}"`);
    }

    let start: number;
    let end: number;
    if (base === '*') {
      start = min;
      end = max;
    } else if (base.includes('-')) {
      const [sStr, eStr, extra] = base.split('-');
      if (extra !== undefined || !/^\d+$/.test(sStr || '') || !/^\d+$/.test(eStr || '')) {
        throw new Error(`无效范围: "${seg}"`);
      }
      start = Number(sStr);
      end = Number(eStr);
      if (start < min || end > (allowSevenAsZero ? 7 : max) || start > end) {
        throw new Error(`范围越界 [${min}-${max}]: "${seg}"`);
      }
    } else {
      if (!/^\d+$/.test(base)) throw new Error(`无效数值: "${seg}"`);
      start = Number(base);
      if (start < min || start > (allowSevenAsZero ? 7 : max)) {
        throw new Error(`数值越界 [${min}-${max}]: "${seg}"`);
      }
      end = slashIdx >= 0 ? max : start;
    }

    for (let v = start; v <= end; v += step) {
      values.add(norm(v));
    }
  }

  if (values.size === 0) throw new Error(`Cron 字段未匹配任何有效值: "${raw}"`);
  return { values, isWildcard };
}

function parseCron(expr: string): { normalized: string; parsed: ParsedCron } {
  const trimmed = String(expr || '').trim();
  if (!trimmed) throw new Error('Cron 表达式不能为空');
  const expanded = CRON_ALIASES[trimmed.toLowerCase()] ?? trimmed;
  const parts = expanded.split(/\s+/);
  if (parts.length !== 5) {
    throw new Error(`Cron 必须为标准 5 段表达式 (分 时 日 月 周)，收到 ${parts.length} 段`);
  }
  const parsed: ParsedCron = {
    minute: parseField(parts[0]!, 0, 59),
    hour: parseField(parts[1]!, 0, 23),
    dom: parseField(parts[2]!, 1, 31),
    month: parseField(parts[3]!, 1, 12),
    dow: parseField(parts[4]!, 0, 6, true),
  };
  return { normalized: parts.join(' '), parsed };
}

export function validateCronExpression(
  expr: string
): { ok: true; normalized: string } | { ok: false; error: string } {
  try {
    const { normalized } = parseCron(expr);
    return { ok: true, normalized };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function getDateParts(
  d: Date,
  tz: string
): { year: number; month: number; dom: number; dow: number; hour: number; minute: number } {
  const lower = tz.toLowerCase();
  if (lower === 'utc' || lower === 'etc/utc') {
    return {
      year: d.getUTCFullYear(),
      month: d.getUTCMonth() + 1,
      dom: d.getUTCDate(),
      dow: d.getUTCDay(),
      hour: d.getUTCHours(),
      minute: d.getUTCMinutes(),
    };
  }
  if (!tz || lower === 'local') {
    return {
      year: d.getFullYear(),
      month: d.getMonth() + 1,
      dom: d.getDate(),
      dow: d.getDay(),
      hour: d.getHours(),
      minute: d.getMinutes(),
    };
  }
  // Named IANA timezone via built-in Intl
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const map: Record<string, string> = {};
  for (const p of fmt.formatToParts(d)) {
    if (p.type !== 'literal') map[p.type] = p.value;
  }
  const dowMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return {
    year: Number(map.year),
    month: Number(map.month),
    dom: Number(map.day),
    dow: dowMap[map.weekday || 'Sun'] ?? 0,
    hour: Number(map.hour) % 24,
    minute: Number(map.minute),
  };
}

function dayMatches(parsed: ParsedCron, dom: number, dow: number): boolean {
  const domMatch = parsed.dom.values.has(dom);
  const dowMatch = parsed.dow.values.has(dow);
  if (!parsed.dom.isWildcard && !parsed.dow.isWildcard) {
    return domMatch || dowMatch;
  }
  return domMatch && dowMatch;
}

/**
 * Computes the next firing Date strictly after `fromDate` (scanning up to 366 days ahead).
 */
export function computeNextCronRun(expr: string, fromDate = new Date(), tz = 'local'): Date {
  const { parsed } = parseCron(expr);
  const startMs = Math.floor(fromDate.getTime() / 60_000) * 60_000 + 60_000;
  const maxMs = startMs + 366 * 86_400_000;
  const lowerTz = (tz || 'local').toLowerCase();
  const isSimpleTz = lowerTz === 'utc' || lowerTz === 'etc/utc' || lowerTz === 'local';

  let cursorMs = startMs;
  while (cursorMs <= maxMs) {
    const d = new Date(cursorMs);
    const p = getDateParts(d, tz);

    if (!parsed.month.values.has(p.month)) {
      if (isSimpleTz) {
        const next =
          lowerTz === 'local'
            ? new Date(p.year, p.month, 1, 0, 0, 0, 0)
            : new Date(Date.UTC(p.year, p.month, 1, 0, 0, 0, 0));
        cursorMs = Math.max(cursorMs + 60_000, next.getTime());
      } else {
        cursorMs += 86_400_000;
      }
      continue;
    }

    if (!dayMatches(parsed, p.dom, p.dow)) {
      if (isSimpleTz) {
        const next =
          lowerTz === 'local'
            ? new Date(p.year, p.month - 1, p.dom + 1, 0, 0, 0, 0)
            : new Date(Date.UTC(p.year, p.month - 1, p.dom + 1, 0, 0, 0, 0));
        cursorMs = Math.max(cursorMs + 60_000, next.getTime());
      } else {
        cursorMs += (24 - p.hour) * 3_600_000 - p.minute * 60_000;
      }
      continue;
    }

    if (!parsed.hour.values.has(p.hour)) {
      cursorMs += (60 - p.minute) * 60_000;
      continue;
    }

    if (!parsed.minute.values.has(p.minute)) {
      cursorMs += 60_000;
      continue;
    }

    return d;
  }

  throw new Error(`Cron 表达式 "${expr}" 在未来 366 天内无匹配触发槽位`);
}
