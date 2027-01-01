import path from 'node:path';
import type { DiffSummary, WriteProposalKind } from '../../shared/schemas.js';

export interface ParsedWriteBlock {
  targetPath: string;
  kind: WriteProposalKind;
  content: string;
}

/**
 * Computes a compact unified diff using common prefix/suffix trimming + bounded LCS.
 * Avoids huge O(M*N) DP tables for untouched regions.
 */
export function computeUnifiedDiff(
  oldText: string | null | undefined,
  newText: string,
  { filePath = 'file', contextLines = 3, maxWindow = 900 }: { filePath?: string; contextLines?: number; maxWindow?: number } = {}
): DiffSummary {
  const b = String(newText ?? '').replace(/\r\n/g, '\n').split('\n');

  if (oldText === null || oldText === undefined) {
    const added = b.length;
    const preview = b
      .slice(0, 120)
      .map((l) => `+${l}`)
      .join('\n');
    return {
      isNewFile: true,
      added,
      removed: 0,
      hunks: 1,
      truncated: b.length > 120,
      diffText: `--- /dev/null\n+++ b/${path.basename(filePath)}\n@@ -0,0 +1,${added} @@\n${preview}${b.length > 120 ? `\n... (+${b.length - 120} more lines)` : ''}`,
    };
  }

  const a = String(oldText).replace(/\r\n/g, '\n').split('\n');

  // Trim identical prefix & suffix first so large files with small edits diff in O(changed^2)
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const midA = a.slice(prefix, a.length - suffix);
  const midB = b.slice(prefix, b.length - suffix);

  if (midA.length === 0 && midB.length === 0) {
    return {
      isNewFile: false,
      added: 0,
      removed: 0,
      hunks: 0,
      truncated: false,
      diffText: `--- a/${path.basename(filePath)}\n+++ b/${path.basename(filePath)}\n(内容完全一致，无变更)`,
    };
  }

  if (midA.length > maxWindow || midB.length > maxWindow) {
    return {
      isNewFile: false,
      added: midB.length,
      removed: midA.length,
      hunks: 1,
      truncated: true,
      diffText: `--- a/${path.basename(filePath)} (${a.length} lines)\n+++ b/${path.basename(filePath)} (${b.length} lines)\n(变更区间超过 ${maxWindow} 行，展示变更概要：-${midA.length} / +${midB.length} 行)`,
    };
  }

  const m = midA.length;
  const n = midB.length;
  const dp: Uint32Array[] = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
  for (let i = m - 1; i >= 0; i -= 1) {
    const row = dp[i]!;
    const nextRow = dp[i + 1]!;
    for (let j = n - 1; j >= 0; j -= 1) {
      if (midA[i] === midB[j]) row[j] = nextRow[j + 1]! + 1;
      else row[j] = nextRow[j]! >= row[j + 1]! ? nextRow[j]! : row[j + 1]!;
    }
  }

  const ops: Array<{ type: ' ' | '-' | '+'; line: string; oldNo: number; newNo: number }> = [];
  // Keep up to contextLines before prefix boundary
  const preStart = Math.max(0, prefix - contextLines);
  for (let k = preStart; k < prefix; k += 1) {
    ops.push({ type: ' ', line: a[k]!, oldNo: k + 1, newNo: k + 1 });
  }

  let i = 0;
  let j = 0;
  let added = 0;
  let removed = 0;
  while (i < m && j < n) {
    if (midA[i] === midB[j]) {
      ops.push({ type: ' ', line: midA[i]!, oldNo: prefix + i + 1, newNo: prefix + j + 1 });
      i += 1;
      j += 1;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      ops.push({ type: '-', line: midA[i]!, oldNo: prefix + i + 1, newNo: prefix + j + 1 });
      removed += 1;
      i += 1;
    } else {
      ops.push({ type: '+', line: midB[j]!, oldNo: prefix + i + 1, newNo: prefix + j + 1 });
      added += 1;
      j += 1;
    }
  }
  while (i < m) {
    ops.push({ type: '-', line: midA[i]!, oldNo: prefix + i + 1, newNo: prefix + j + 1 });
    removed += 1;
    i += 1;
  }
  while (j < n) {
    ops.push({ type: '+', line: midB[j]!, oldNo: prefix + i + 1, newNo: prefix + j + 1 });
    added += 1;
    j += 1;
  }

  const sufEnd = Math.min(suffix, contextLines);
  for (let k = 0; k < sufEnd; k += 1) {
    const oldIdx = a.length - suffix + k;
    const newIdx = b.length - suffix + k;
    ops.push({ type: ' ', line: a[oldIdx]!, oldNo: oldIdx + 1, newNo: newIdx + 1 });
  }

  const changeIndices: number[] = [];
  ops.forEach((op, idx) => {
    if (op.type !== ' ') changeIndices.push(idx);
  });

  const ranges: Array<[number, number]> = [];
  for (const idx of changeIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(ops.length - 1, idx + contextLines);
    if (ranges.length > 0 && start <= ranges[ranges.length - 1]![1] + 1) {
      ranges[ranges.length - 1]![1] = Math.max(ranges[ranges.length - 1]![1], end);
    } else {
      ranges.push([start, end]);
    }
  }

  const out = [`--- a/${path.basename(filePath)}`, `+++ b/${path.basename(filePath)}`];
  for (const [start, end] of ranges) {
    const slice = ops.slice(start, end + 1);
    const oldStart = slice[0]!.oldNo;
    const newStart = slice[0]!.newNo;
    const oldCount = slice.filter((x) => x.type !== '+').length;
    const newCount = slice.filter((x) => x.type !== '-').length;
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (const op of slice) {
      out.push(`${op.type}${op.line}`);
    }
  }

  const fullText = out.join('\n');
  const truncated = fullText.length > 24_000;
  return {
    isNewFile: false,
    added,
    removed,
    hunks: ranges.length,
    truncated,
    diffText: truncated ? `${fullText.slice(0, 24_000)}\n... (Diff 已截断)` : fullText,
  };
}

/**
 * Applies one or more SEARCH/REPLACE blocks:
 *   <<<<<<< SEARCH
 *   old lines
 *   =======
 *   new lines
 *   >>>>>>> REPLACE
 */
export function applySearchReplacePatch(originalText: string, patchText: string): string {
  const normalizedOrig = originalText.replace(/\r\n/g, '\n');
  const hasCrlf = originalText.includes('\r\n');
  const blockRe = /<{5,9}\s*SEARCH\s*\r?\n([\s\S]*?)\r?\n={5,9}\s*\r?\n([\s\S]*?)\r?\n>{5,9}\s*REPLACE/g;

  const blocks: Array<{ search: string; replace: string }> = [];
  let m: RegExpExecArray | null;
  while ((m = blockRe.exec(patchText)) !== null) {
    blocks.push({
      search: m[1]!.replace(/\r\n/g, '\n'),
      replace: m[2]!.replace(/\r\n/g, '\n'),
    });
  }

  if (blocks.length === 0) {
    throw new Error('补丁缺少有效的 <<<<<<< SEARCH / ======= / >>>>>>> REPLACE 区块');
  }

  let current = normalizedOrig;
  for (let idx = 0; idx < blocks.length; idx += 1) {
    const { search, replace } = blocks[idx]!;
    if (!search) {
      throw new Error(`第 ${idx + 1} 个 SEARCH 区块为空，拒绝盲替换`);
    }
    const firstPos = current.indexOf(search);
    if (firstPos === -1) {
      throw new Error(`第 ${idx + 1} 个 SEARCH 区块在目标文件中未找到精确匹配`);
    }
    const secondPos = current.indexOf(search, firstPos + search.length);
    if (secondPos !== -1) {
      throw new Error(`第 ${idx + 1} 个 SEARCH 区块在目标文件中匹配到多处，请补充上下文使其唯一`);
    }
    current = current.slice(0, firstPos) + replace + current.slice(firstPos + search.length);
  }

  return hasCrlf ? current.replace(/\n/g, '\r\n') : current;
}

/**
 * Applies a standard unified diff (`@@ -oldStart,oldCount +newStart,newCount @@`) to originalText.
 */
export function applyUnifiedDiffPatch(originalText: string, diffText: string): string {
  const hasCrlf = originalText.includes('\r\n');
  const origLines = originalText.replace(/\r\n/g, '\n').split('\n');
  const patchLines = diffText.replace(/\r\n/g, '\n').split('\n');

  const hunks: Array<{ oldStart: number; lines: string[] }> = [];
  let currentHunk: { oldStart: number; lines: string[] } | null = null;

  for (const line of patchLines) {
    const header = line.match(/^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/);
    if (header) {
      currentHunk = { oldStart: Number(header[1]), lines: [] };
      hunks.push(currentHunk);
      continue;
    }
    if (!currentHunk) continue;
    if (line.startsWith(' ') || line.startsWith('-') || line.startsWith('+')) {
      currentHunk.lines.push(line);
    } else if (line.startsWith('\\ No newline')) {
      continue;
    }
  }

  if (hunks.length === 0) {
    throw new Error('Unified Diff 中未找到有效的 @@ hunk 头');
  }

  const out: string[] = [];
  let cursor = 0;

  for (let hIdx = 0; hIdx < hunks.length; hIdx += 1) {
    const hunk = hunks[hIdx]!;
    const expectedIdx = Math.max(0, hunk.oldStart - 1);
    const oldExpected = hunk.lines.filter((l) => l.startsWith(' ') || l.startsWith('-')).map((l) => l.slice(1));

    // Allow small line-number drift (+/- 15 lines) via exact sequence search
    let matchIdx = -1;
    const searchMin = Math.max(cursor, expectedIdx - 15);
    const searchMax = Math.min(origLines.length - oldExpected.length, expectedIdx + 15);
    const matchesAt = (pos: number): boolean => {
      for (let k = 0; k < oldExpected.length; k += 1) {
        if (origLines[pos + k] !== oldExpected[k]) return false;
      }
      return true;
    };

    if (expectedIdx >= cursor && expectedIdx <= origLines.length - oldExpected.length && matchesAt(expectedIdx)) {
      matchIdx = expectedIdx;
    } else {
      for (let pos = searchMin; pos <= searchMax; pos += 1) {
        if (matchesAt(pos)) {
          matchIdx = pos;
          break;
        }
      }
    }

    if (matchIdx === -1) {
      throw new Error(`Unified Diff 第 ${hIdx + 1} 个 Hunk 上下文不匹配，无法安全应用`);
    }

    out.push(...origLines.slice(cursor, matchIdx));
    let localPos = matchIdx;
    for (const l of hunk.lines) {
      const prefix = l[0];
      const text = l.slice(1);
      if (prefix === ' ') {
        out.push(origLines[localPos]!);
        localPos += 1;
      } else if (prefix === '-') {
        localPos += 1;
      } else if (prefix === '+') {
        out.push(text);
      }
    }
    cursor = localPos;
  }

  out.push(...origLines.slice(cursor));
  const joined = out.join('\n');
  return hasCrlf ? joined.replace(/\n/g, '\r\n') : joined;
}

/**
 * Extracts explicit structured `[WRITE-FILE]` and `[PATCH-FILE]` blocks with fence-length awareness
 * (handles nested triple-backticks inside 4-backtick outer fences).
 * Deliberately removes legacy Tier 3 fuzzy prose heuristics that caused unintended file overwrites!
 */
export function parseStructuredWriteBlocks(text: string): ParsedWriteBlock[] {
  if (!text) return [];
  const results: ParsedWriteBlock[] = [];
  const seen = new Set<string>();

  const pushUnique = (targetPath: string, kind: WriteProposalKind, content: string) => {
    const cleanPath = String(targetPath || '').trim().replace(/^["'`]+|["'`]+$/g, '');
    if (!cleanPath || !content) return;
    const key = `${cleanPath.toLowerCase()}::${kind}::${content.slice(0, 64)}::${content.length}`;
    if (seen.has(key)) return;
    seen.add(key);
    results.push({ targetPath: cleanPath, kind, content });
  };

  // Match variable-length backtick fences (3+ backticks) accurately
  const explicitTagRe =
    /(?:\[|<<<)\s*(WRITE|PATCH)[-_]FILE\s+path=["']([^"'\r\n]+)["'](?:\s+mode=["'](overwrite|append|search_replace|unified_diff)["'])?\s*(?:\]|>>>)[\s\r\n]*(?:(?:代码段|Code snippet)[\s\r\n]*)?(`{3,})[^\n`]*\r?\n([\s\S]*?)\r?\n\4(?=\s|$)/gi;

  let m: RegExpExecArray | null;
  while ((m = explicitTagRe.exec(text)) !== null) {
    const tagType = m[1]!.toUpperCase();
    const targetPath = m[2]!;
    const rawMode = (m[3] || '').toLowerCase();
    const body = m[5]!;
    let kind: WriteProposalKind;
    if (tagType === 'PATCH') {
      kind = rawMode === 'unified_diff' ? 'patch_unified' : 'patch_search_replace';
    } else {
      kind = rawMode === 'append' ? 'append' : 'overwrite';
    }
    pushUnique(targetPath, kind, body);
  }

  // Legacy ```write-file path="..." ...```
  const legacyFenceRe = /(`{3,})write-file\s+path="([^"]+)"(?:\s+mode="(overwrite|append)")?\s*\r?\n([\s\S]*?)\r?\n\1(?=\s|$)/gi;
  while ((m = legacyFenceRe.exec(text)) !== null) {
    const kind: WriteProposalKind = m[3]?.toLowerCase() === 'append' ? 'append' : 'overwrite';
    pushUnique(m[2]!, kind, m[4]!);
  }

  // First-line explicit comment header inside fenced code block
  const commentTagRe =
    /(`{3,})[^\n`]*\r?\n\s*(?:<!--|\/\/|#)\s*WRITE[-_]FILE\s+path=["']([^"'\r\n]+)["'](?:\s+mode=["'](overwrite|append)["'])?\s*(?:-->)?\s*\r?\n([\s\S]*?)\r?\n\1(?=\s|$)/gi;
  while ((m = commentTagRe.exec(text)) !== null) {
    const kind: WriteProposalKind = m[3]?.toLowerCase() === 'append' ? 'append' : 'overwrite';
    pushUnique(m[2]!, kind, m[4]!);
  }

  return results;
}
