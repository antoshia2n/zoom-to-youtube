/**
 * zoom-to-youtube / shelf.ts（第28版・2026-11-06 開発部・便 2「録画の棚」）
 *
 * マーケくんのシアニン用画面「録画」から結び（ArchiveApi）で呼ぶ。R2 の録画を棚に並べ、共有リンクを出す・止める・期限、
 * 名前と会の種類を整え、怪しいものを点検に集める。作る前の 1 枚とデモに Naoki OK（2026-11-06 14:21・置き場は 15:02）。
 *
 * 決め
 *   ・共有の設定（止める・期限）の正本はここ（R2 の share/t/）。管理シートの U・V は写し
 *   ・名前の正本：管理シートに行がある録画（新しい録画・台帳と結び付いた古い録画）はシートの E 列。ここでは変えない
 *     それ以外は shelf/meta/<番号>.json の上書き（無ければ名前付けの名前）
 *   ・会の種類の案（「その他」から）は AI（Workers AI）が文字起こしから出し、Naoki が承認したときだけ反映する
 *   ・消すのは今までどおり zoom_archive__delete（ここでは消さない）
 */

import { outputText, parseJson, type ArchiveEnv } from "./archive";
import { mainVideo, recKey, type LegacyRec } from "./legacy";
import {
  cleanKey,
  ensureShort,
  jKey,
  lKey,
  linkFor,
  mediaFor,
  newToken,
  playerCues,
  playerClean,
  readJson,
  shortHostOk,
  streamVideo,
  tKey,
  todayJst,
  type ShareRec,
} from "./share";
import { parseDescription, playerHtml } from "./player";
import { listUploads } from "./upload";

export const KAIS = ["セミナー", "打ち合わせ", "個別相談", "Zoom添削", "その他"] as const;
type Kai = (typeof KAIS)[number];

const metaKey = (id: string) => `shelf/meta/${id.replace(/[^A-Za-z0-9._-]/g, "_")}.json`;
const sugKey = (id: string) => `shelf/sug/${id.replace(/[^A-Za-z0-9._-]/g, "_")}.json`;
const jobKeyOf = (recId: string) => "job/" + recId.replace(/[^A-Za-z0-9._-]/g, "_") + ".json";

interface JobLike {
  recId: string;
  date?: string;
  title?: string;
  size?: number;
  r2Key?: string;
  r2Done?: boolean;
  r2DeletedAt?: string;
  youtubeUrl?: string;
  naming?: { title?: string; kai?: string; description?: string };
}

interface Meta {
  title?: string;
  kai?: Kai;
  /** 便 A（2026-11-06）：ラベル（自由に付ける札・複数） */
  labels?: string[];
  /** 第33版（2026-11-12）：出し先のスイッチ。無ければ会の種類と収録日から決める（routeDefault） */
  yt?: boolean;
  site?: boolean;
  /** 入れるコース（無ければ会の種類ごとの決まりのコース） */
  course?: string;
  /** マーケくんが会員サイトに入れ、知らせを送り終えた時刻と、そのコンテンツ */
  routeDoneAt?: string;
  routeContent?: string;
  /** 第39版（2026-11-15）：サムネの言葉。型 A（帯）に流し込む。ai＝文字起こしから自動・hand＝手で編集・title＝題名から */
  thumb?: Thumb;
  updatedAt: string;
}

export interface Thumb {
  big: string;
  sub: string;
  by: "ai" | "hand" | "title";
  at: string;
  /** 作り方の版。THUMB_V より古い AI の言葉は作り直す（第40版：長すぎる補足を途中で切っていた・大げさな言葉） */
  v?: number;
}

const THUMB_V = 2;

export const ISSUE_EMPTY = "ほぼ空（1 分未満か 10MB 未満）";
/** 第31版：同じ名前の録画がほかにもある（2026-11-06 会員サイトに入れるとき取り違えた件） */
export const ISSUE_SAME_NAME = "同じ名前の録画がほかにもある";

/** ラベルの揺れ（全角半角・空白・大文字小文字）を同じものとして見るための鍵 */
export function labelKey(s: string): string {
  return s.normalize("NFKC").replace(/\s+/g, "").toLowerCase();
}
/** 入ってきたラベルを、すでにある同じラベルの書き方にそろえる */
function canonLabel(v: string, known: string[]): string {
  const t = v.normalize("NFKC").replace(/[\r\n\t]+/g, " ").trim().slice(0, 30);
  return known.find((k) => labelKey(k) === labelKey(t)) ?? t;
}

interface Sug {
  kai: Kai | null;
  why: string;
  at: string;
}

export interface ShelfRow {
  id: string;
  /** 第32版：upload＝手で上げた動画・音声（便 C） */
  kind: "new" | "legacy" | "upload";
  date: string;
  title: string;
  kai: string;
  /** 管理シートに行がある（名前の正本がシートの E 列） */
  managed: boolean;
  minutes: number | null;
  size_gb: number | null;
  youtube: boolean;
  share: null | { link: string; state: "on" | "stop" | "expired"; views: number; expires: string | null; last_viewed_at: string | null };
  labels: string[];
  suggest_kai: { kai: string; why: string } | null;
  suggest_name: string | null;
  issues: string[];
  /** 第33版：YouTube の住所（限定公開。シアニン用の画面とマーケくんの中だけで使う） */
  youtube_url: string | null;
  /** 第33版：出し先のスイッチ */
  route: RouteView;
  /** 第39版：サムネの言葉（まだ無ければ null） */
  thumb: Thumb | null;
}

export interface RouteView {
  youtube: boolean;
  site: boolean;
  /** YouTube へ上げられる録画か（新しい録画だけ。古い録画・手で上げたものは上げない） */
  youtube_possible: boolean;
  /** スイッチを手で変えていない（会の種類と収録日から決めた値） */
  auto: boolean;
  course_id: string | null;
  done_at: string | null;
  content_id: string | null;
}

/* ------------------------------------------------------------------ */
/* 出し先のスイッチ（第33版・2026-11-12 Naoki OK）                      */
/*   ・この日以降に録った録画は、会の種類で最初の値が決まる                */
/*     セミナー → YouTube も会員サイトもオン／ほかはオフ                   */
/*   ・それより前の録画はオフ（古い録画が一斉に YouTube へ上がらないため）  */
/*   ・会員サイトへ入れるのはマーケくん（1 時間ごと）。ここは値を持つだけ   */
/* ------------------------------------------------------------------ */

export const ROUTE_FROM = "2026-11-12";
const ROUTE_KEY = "shelf/route.json";

interface RouteConfig {
  /** 会の種類ごとの入れ先のコース（会員サイトのコースの id） */
  courses: Partial<Record<Kai, string>>;
  updatedAt?: string;
}

export function routeDefault(kai: string, date: string): boolean {
  return kai === "セミナー" && !!date && date >= ROUTE_FROM;
}

export async function routeConfig(env: ArchiveEnv): Promise<{ ok: true; from: string; courses: Partial<Record<Kai, string>> }> {
  const c = await readJson<RouteConfig>(env.STORE, ROUTE_KEY);
  return { ok: true, from: ROUTE_FROM, courses: c?.courses ?? {} };
}

export async function routeConfigSet(env: ArchiveEnv, courses: Record<string, string | null>): Promise<object> {
  const cur = (await readJson<RouteConfig>(env.STORE, ROUTE_KEY)) ?? { courses: {} };
  for (const [k, v] of Object.entries(courses ?? {})) {
    if (!(KAIS as readonly string[]).includes(k)) return { ok: false, error: "bad_kai" };
    const id = String(v ?? "").trim();
    if (id && !/^[A-Za-z0-9-]{8,64}$/.test(id)) return { ok: false, error: "bad_course" };
    if (id) cur.courses[k as Kai] = id;
    else delete cur.courses[k as Kai];
  }
  cur.updatedAt = new Date().toISOString();
  await env.STORE.put(ROUTE_KEY, JSON.stringify(cur));
  return { ok: true, courses: cur.courses };
}

function routeView(it: { kind: string; date: string; youtube: boolean }, kai: string, meta: Meta | undefined): RouteView {
  const def = routeDefault(kai, it.date);
  const possible = it.kind === "new" || it.youtube;
  return {
    youtube: possible && (meta?.yt ?? def),
    site: meta?.site ?? def,
    youtube_possible: possible,
    auto: meta?.yt === undefined && meta?.site === undefined,
    course_id: meta?.course ?? null,
    done_at: meta?.routeDoneAt ?? null,
    content_id: meta?.routeContent ?? null,
  };
}

/** スイッチを変える。route_reset で手の値を外し、会の種類からの値に戻す */
export async function routeSet(
  env: ArchiveEnv,
  id: string,
  opts: { youtube?: boolean; site?: boolean; course_id?: string | null; reset?: boolean },
): Promise<object> {
  const it = await findItem(env, String(id ?? ""));
  if (!it) return { ok: false, error: "not_found" };
  const cur = (await readJson<Meta>(env.STORE, metaKey(it.id))) ?? { updatedAt: "" };
  if (opts.reset) {
    delete cur.yt;
    delete cur.site;
  }
  if (typeof opts.youtube === "boolean") {
    if (opts.youtube && it.kind !== "new" && !it.youtube) return { ok: false, error: "youtube_not_possible", note: "YouTube へ上げられるのは 11/02 以降に Zoom で録った録画だけ" };
    cur.yt = opts.youtube;
  }
  if (typeof opts.site === "boolean") cur.site = opts.site;
  if (opts.course_id !== undefined) {
    const c = String(opts.course_id ?? "").trim();
    if (c && !/^[A-Za-z0-9-]{8,64}$/.test(c)) return { ok: false, error: "bad_course" };
    cur.course = c || undefined;
  }
  cur.updatedAt = new Date().toISOString();
  await env.STORE.put(metaKey(it.id), JSON.stringify(cur));
  return { ok: true, route: routeView(it, cur.kai ?? it.baseKai, cur) };
}

/** マーケくんが会員サイトに入れ、知らせを送り終えたら呼ぶ（同じ録画を二度入れないため） */
export async function routeDone(env: ArchiveEnv, id: string, contentId: string): Promise<object> {
  const it = await findItem(env, String(id ?? ""));
  if (!it) return { ok: false, error: "not_found" };
  const cur = (await readJson<Meta>(env.STORE, metaKey(it.id))) ?? { updatedAt: "" };
  cur.routeDoneAt = new Date().toISOString();
  cur.routeContent = String(contentId ?? "").slice(0, 64) || undefined;
  cur.updatedAt = cur.routeDoneAt;
  await env.STORE.put(metaKey(it.id), JSON.stringify(cur));
  return { ok: true, done_at: cur.routeDoneAt };
}

/** YouTube へ上げる候補（棚のスイッチがオンで、まだ上がっていない新しい録画） */
export async function shelfYoutubeCandidates(env: ArchiveEnv): Promise<{ jobKey: string; title: string; label: string }[]> {
  const all = await items(env);
  const metas = await listJsonCached<Meta>(env.STORE, "shelf/meta/");
  const out: { jobKey: string; title: string; label: string }[] = [];
  for (const it of all) {
    if (it.kind !== "new" || it.youtube || !it.playable) continue;
    const meta = metas.get(metaKey(it.id));
    const kai = meta?.kai ?? it.baseKai;
    if (!routeView(it, kai, meta).youtube) continue;
    out.push({ jobKey: jobKeyOf(it.id), title: it.baseTitle || `${it.date}｜${kai}｜録画`, label: "録画の棚のスイッチ" });
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* 小物                                                                */
/* ------------------------------------------------------------------ */

/**
 * 第44版（2026-11-16）：棚で手で直した題名と会の種類（shelf/meta/）を、録画の番号ごとに返す。
 * 一覧と AI の検索（zoom_archive__list・search）を棚の題名にそろえるため。
 * 管理シートと結び付いた録画（managed）はシートが正本なので、呼ぶ側で外す
 */
export async function shelfMetaById(env: ArchiveEnv): Promise<Map<string, { title?: string; kai?: string }>> {
  const metas = await listJsonCached<Meta>(env.STORE, "shelf/meta/");
  const out = new Map<string, { title?: string; kai?: string }>();
  for (const [key, m] of metas) {
    const id = key.replace(/^shelf\/meta\//, "").replace(/\.json$/, "");
    const title = (m.title ?? "").trim();
    if (title || m.kai) out.set(id, { title: title || undefined, kai: m.kai });
  }
  return out;
}

async function listJson<T>(store: R2Bucket, prefix: string): Promise<Map<string, T>> {
  const out = new Map<string, T>();
  let cursor: string | undefined;
  for (let g = 0; g < 50; g++) {
    const page = await store.list({ prefix, cursor });
    await Promise.all(
      page.objects.map(async (o) => {
        const v = await readJson<T>(store, o.key);
        if (v) out.set(o.key, v);
      }),
    );
    if (!page.truncated) break;
    cursor = page.cursor;
  }
  return out;
}

/**
 * 第57版（2026-12-01 Naoki「素材の棚の読み込みが遅い」）：listJson の控えつき。
 * 録画の棚を開くたびに shelf/meta/・shelf/sug/ の小さな JSON を 1 つずつ全部読んでいた（一覧が 20 秒を超えて打ち切り・今週の確認 約 11 秒）。
 * 中身を cache/list/<prefix>.json に 1 つにまとめて持ち、置き場の一覧（1 回の list で 1000 件）の uploaded と比べて、
 * 変わったものと新しいものだけを読み直す。消えたものは一覧に出ないので控えからも落ちる。書く側は何も変えなくてよい。
 */
interface ListCache<T> { v: 1; e: Record<string, { u: number; d: T | null }> }
const listCacheKey = (prefix: string) => "cache/list/" + prefix.replace(/[^A-Za-z0-9]/g, "_") + ".json";
async function listJsonCached<T>(store: R2Bucket, prefix: string): Promise<Map<string, T>> {
  const cKey = listCacheKey(prefix);
  let prev: ListCache<T>["e"] = {};
  try {
    const c = await readJson<ListCache<T>>(store, cKey);
    if (c && c.v === 1 && c.e) prev = c.e;
  } catch {
    /* 控えが壊れていたら、全部読み直して作り直す */
  }
  const next: ListCache<T>["e"] = {};
  const toRead: { key: string; u: number }[] = [];
  let cursor: string | undefined;
  let listedAll = false;
  for (let g = 0; g < 50; g++) {
    const page = await store.list({ prefix, cursor });
    for (const o of page.objects) {
      const u = o.uploaded instanceof Date ? o.uploaded.getTime() : Date.parse(String(o.uploaded));
      const p = prev[o.key];
      if (p && p.u === u) next[o.key] = p;
      else toRead.push({ key: o.key, u });
    }
    if (!page.truncated) {
      listedAll = true;
      break;
    }
    cursor = page.cursor;
  }
  for (let i = 0; i < toRead.length; i += 50) {
    await Promise.all(
      toRead.slice(i, i + 50).map(async ({ key, u }) => {
        let d: T | null = null;
        try {
          d = await readJson<T>(store, key);
        } catch {
          d = null;
        }
        next[key] = { u, d };
      }),
    );
  }
  const dropped = Object.keys(prev).some((k) => !(k in next));
  if (listedAll && (toRead.length || dropped)) await store.put(cKey, JSON.stringify({ v: 1, e: next }));
  const out = new Map<string, T>();
  for (const [k, x] of Object.entries(next)) if (x.d) out.set(k, x.d);
  return out;
}

/** 題名の中の日付（2026-10-28・2026/10/28・10月28日・26年10月28日・10_28）を「月-日」で。無ければ null */
export function titleMonthDay(title: string): string | null {
  const t = title.normalize("NFKC");
  let m = t.match(/(?:^|\D)(?:\d{2,4})[-/.](\d{1,2})[-/.](\d{1,2})(?:\D|$)/);
  if (m) return `${Number(m[1])}-${Number(m[2])}`;
  m = t.match(/(\d{1,2})月(\d{1,2})日/);
  if (m) return `${Number(m[1])}-${Number(m[2])}`;
  m = t.match(/^(\d{1,2})_(\d{1,2})(?:\D|$)/);
  if (m) return `${Number(m[1])}-${Number(m[2])}`;
  return null;
}

const CANON = /^\d{4}-\d{2}-\d{2}｜[^｜]+｜.+/;

/** 名前を「日付｜会｜話題」にそろえた案。すでにその形なら null */
export function canonicalName(date: string, kai: string, title: string): string | null {
  if (!date) return null;
  if (CANON.test(title)) {
    // 会の部分だけが違う（承認で会を変えた）ときは差し替える
    const parts = title.split("｜");
    if (parts[0] === date && parts[1] === kai) return null;
    return [date, kai, ...parts.slice(2)].join("｜");
  }
  let topic = title.normalize("NFKC").trim();
  topic = topic
    .replace(/^\d{2,4}[-/.]\d{1,2}[-/.]\d{1,2}\s*[｜|]?\s*/, "")
    .replace(/^\d{2}年\d{1,2}月\d{1,2}日\s*[｜|]?\s*/, "")
    .replace(/^\d{1,2}月\d{1,2}日\s*[｜|]?\s*/, "")
    .replace(/^\d{1,2}_\d{1,2}\s*[｜|]?\s*/, "")
    .replace(new RegExp(`^(${KAIS.join("|")})\\s*[｜|]\\s*`), "")
    .replace(/[「」『』]/g, "")
    .replace(/[｜|]/g, " ")
    .trim();
  if (!topic) topic = "録画";
  return `${date}｜${kai}｜${topic}`;
}

function shareView(rec: ShareRec | null, shortOk: boolean): ShelfRow["share"] {
  if (!rec) return null;
  const expired = !!rec.expires && todayJst() > rec.expires;
  return {
    link: linkFor(rec, shortOk),
    state: rec.stopped ? "stop" : expired ? "expired" : "on",
    views: rec.views ?? 0,
    expires: rec.expires ?? null,
    last_viewed_at: rec.lastViewedAt ?? null,
  };
}

/* ------------------------------------------------------------------ */
/* 棚の一覧                                                            */
/* ------------------------------------------------------------------ */

interface Item {
  id: string;
  kind: "new" | "legacy" | "upload";
  date: string;
  baseTitle: string;
  baseKai: string;
  managed: boolean;
  minutes: number | null;
  sizeGb: number | null;
  youtube: boolean;
  /** 第33版：YouTube の住所 */
  youtubeUrl?: string;
  /** 共有の控えを引く置き場（新しい録画は share/j/、古い録画は share/l/） */
  shareIndex: string;
  /** 結び付いた台帳の控え（古い録画のとき）。こちらに共有があればそれを使う */
  jobShareIndex?: string;
  playable: boolean;
}

const ITEMS_KEY = "shelf/items.json";
/** 控えのまとめが古くなったとみなす時間（5 分ごとの処理が作り直す。止まっていたときだけ開いた側で作り直す） */
const ITEMS_STALE_MS = 30 * 60 * 1000;

/**
 * 棚の元（録画 1 本 1 行）。控えを 520 本余り読むので 20 秒を超えることがある（中継の打ち切りに当たる）。
 * 5 分ごとの処理が shelf/items.json にまとめ、開くときはそれを 1 回読むだけにする（2026-11-06 第28版の直し）。
 */
async function items(env: ArchiveEnv, fresh = false): Promise<Item[]> {
  if (!fresh) {
    const c = await readJson<{ at: string; items: Item[] }>(env.STORE, ITEMS_KEY);
    if (c && Date.now() - Date.parse(c.at) < ITEMS_STALE_MS) return c.items;
  }
  return refreshShelfItems(env);
}

/** 控えを読み直して shelf/items.json を作り直す（5 分ごとの処理の最後に呼ぶ） */
export async function refreshShelfItems(env: ArchiveEnv): Promise<Item[]> {
  const built = await buildItems(env);
  await env.STORE.put(ITEMS_KEY, JSON.stringify({ at: new Date().toISOString(), items: built }));
  return built;
}

async function buildItems(env: ArchiveEnv): Promise<Item[]> {
  const jobs = await listJson<JobLike>(env.STORE, "job/");
  const legacy = [...(await listJson<LegacyRec>(env.STORE, "legacy/rec/")).values()];
  const covered = new Set(legacy.map((r) => r.match?.jobRecId ?? "").filter(Boolean));
  const out: Item[] = [];
  for (const [key, j] of jobs) {
    if (!j.recId) continue;
    const inR2 = !!j.r2Done && !j.r2DeletedAt;
    if (covered.has(j.recId) && !inR2) continue; // 古い録画の行 1 本にまとめる（一覧と同じ）
    if (!inR2) continue;
    out.push({
      id: j.recId,
      kind: "new",
      date: j.date ?? "",
      baseTitle: j.naming?.title ?? j.title ?? "",
      baseKai: j.naming?.kai ?? "その他",
      managed: true,
      minutes: null,
      sizeGb: j.size ? Math.round((j.size / 1073741824) * 100) / 100 : null,
      youtube: !!j.youtubeUrl,
      youtubeUrl: j.youtubeUrl,
      shareIndex: jKey(key),
      playable: !!j.r2Key,
    });
  }
  for (const r of legacy) {
    if (r.r2DeletedAt || !r.r2Done) continue;
    out.push({
      id: r.uuid,
      kind: "legacy",
      date: r.date,
      baseTitle: r.match?.title ?? r.naming?.title ?? "",
      baseKai: r.naming?.kai ?? "その他",
      managed: !!r.match?.jobRecId,
      minutes: r.durationSec ? Math.round(r.durationSec / 60) : null,
      sizeGb: Math.round((r.totalSize / 1073741824) * 100) / 100,
      youtube: !!r.match?.youtubeUrl,
      youtubeUrl: r.match?.youtubeUrl,
      shareIndex: lKey(r.uuid),
      jobShareIndex: r.match?.jobRecId ? jKey(jobKeyOf(r.match.jobRecId)) : undefined,
      playable: !!mainVideo(r.files)?.r2Key,
    });
  }
  // 第32版（便 C）：手で上げた動画・音声。入れ終わったものだけ
  for (const u of await listUploads(env.STORE)) {
    if (u.state !== "done") continue;
    out.push({
      id: u.id,
      kind: "upload",
      date: u.date,
      baseTitle: u.title,
      baseKai: u.kai || "その他",
      managed: false,
      minutes: null,
      sizeGb: Math.round((u.size / 1073741824) * 100) / 100,
      youtube: false,
      shareIndex: uKey(u.id),
      playable: true,
    });
  }
  return out;
}

/** 第32版：手で上げた録画の共有の控え（新しい録画は share/j/、古い録画は share/l/） */
const uKey = (id: string) => `share/u/${id.replace(/[^A-Za-z0-9_-]/g, "_")}`;

/** 共有の控え・見る画面に渡す「どの録画か」 */
function recRef(it: Item): Pick<ShareRec, "jobKey" | "legacyId" | "uploadId"> {
  return {
    jobKey: it.kind === "new" ? jobKeyOf(it.id) : "",
    ...(it.kind === "legacy" ? { legacyId: it.id } : {}),
    ...(it.kind === "upload" ? { uploadId: it.id } : {}),
  };
}

async function listKeys(store: R2Bucket, prefix: string): Promise<Set<string>> {
  const out = new Set<string>();
  let cursor: string | undefined;
  for (let g = 0; g < 50; g++) {
    const page = await store.list({ prefix, cursor });
    for (const o of page.objects) out.add(o.key);
    if (!page.truncated) break;
    cursor = page.cursor;
  }
  return out;
}

/** 共有の控えを引く。have を渡すと、置き場の一覧に無いものは読まない（読む回数を抑える） */
async function shareOf(env: ArchiveEnv, it: Item, have?: Set<string>): Promise<ShareRec | null> {
  for (const idx of [it.shareIndex, it.jobShareIndex]) {
    if (!idx || (have && !have.has(idx))) continue;
    const token = (await (await env.STORE.get(idx))?.text()) ?? "";
    if (!token) continue;
    const rec = await readJson<ShareRec>(env.STORE, tKey(token));
    if (rec) return rec;
  }
  return null;
}

export async function shelfList(env: ArchiveEnv): Promise<{ ok: true; total: number; counts: Record<string, number>; short_link_ready: boolean; rows: ShelfRow[]; took_ms: Record<string, number> }> {
  // 第57版：どこで時間がかかったかを返す（棚の遅さを次に測るため）。読み込みは並べて走らせる
  const t0 = Date.now();
  const took: Record<string, number> = {};
  const lap = <X>(name: string, p: Promise<X>) => p.then((v) => ((took[name] = Date.now() - t0), v));
  const [all, metas, sugs, thumbs, shortOk, haveJ, haveL, haveU] = await Promise.all([
    lap("items", items(env)),
    lap("meta", listJsonCached<Meta>(env.STORE, "shelf/meta/")),
    lap("sug", listJsonCached<Sug>(env.STORE, "shelf/sug/")),
    lap("thumbs", readThumbs(env)),
    shortHostOk(env.STORE),
    listKeys(env.STORE, "share/j/"),
    listKeys(env.STORE, "share/l/"),
    listKeys(env.STORE, "share/u/"),
  ]);
  const rows: ShelfRow[] = [];
  // 共有の控えは数十件なので 1 件ずつ引く（並べて引く）
  const have = new Set([...haveJ, ...haveL, ...haveU]);
  const shares = await lap("shares", Promise.all(all.map((it) => shareOf(env, it, have))));
  all.forEach((it, i) => {
    const meta = metas.get(metaKey(it.id));
    const sug = sugs.get(sugKey(it.id));
    const kai = meta?.kai ?? it.baseKai;
    const title = (!it.managed && meta?.title) || it.baseTitle || `${it.date}｜${kai}｜録画`;
    const issues: string[] = [];
    const md = titleMonthDay(title);
    if (md && it.date) {
      const [, mm, dd] = it.date.split("-").map(Number);
      if (md !== `${mm}-${dd}`) issues.push("名前の日付と収録日が合わない");
    }
    // 手で上げたものは短い動画もあるので「ほぼ空」の点検に入れない
    if (it.kind !== "upload" && ((it.sizeGb !== null && it.sizeGb < 0.01) || (it.minutes !== null && it.minutes < 1))) issues.push(ISSUE_EMPTY);
    if (!it.playable) issues.push("見る画面で流せる動画が無い（音声だけなど）");
    rows.push({
      id: it.id,
      kind: it.kind,
      date: it.date,
      title,
      kai,
      managed: it.managed,
      minutes: it.minutes,
      size_gb: it.sizeGb,
      youtube: it.youtube,
      share: shareView(shares[i], shortOk),
      labels: meta?.labels ?? [],
      suggest_kai: kai === "その他" && sug?.kai && sug.kai !== "その他" ? { kai: sug.kai, why: sug.why } : null,
      // 日付が合わないものは中身が別の回の見込みなので、そろえる案は出さず点検に回す
      suggest_name: it.managed || issues.includes("名前の日付と収録日が合わない") ? null : canonicalName(it.date, kai, title),
      issues,
      youtube_url: it.youtubeUrl ?? null,
      route: routeView(it, kai, meta),
      thumb: thumbs[it.id] ?? meta?.thumb ?? null,
    });
  });
  // 同じ名前（空白と全角半角の違いは同じとみなす）が 2 本以上あるものに印を付ける
  const nameKey = (t: string) => t.normalize("NFKC").replace(/\s+/g, "");
  const byName = new Map<string, number>();
  for (const r of rows) byName.set(nameKey(r.title), (byName.get(nameKey(r.title)) ?? 0) + 1);
  for (const r of rows) if ((byName.get(nameKey(r.title)) ?? 0) > 1) r.issues.push(ISSUE_SAME_NAME);
  rows.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  const counts: Record<string, number> = { all: rows.length };
  for (const k of KAIS) counts[k] = rows.filter((r) => r.kai === k).length;
  counts.shared = rows.filter((r) => r.share?.state === "on").length;
  counts.suggest = rows.filter((r) => r.suggest_kai || r.suggest_name).length;
  counts.issues = rows.filter((r) => r.issues.length).length;
  // 便 A：会の種類の案の進み具合（5 分ごとの処理が少しずつ出す）
  counts.sug_pending = all.filter((it) => (metas.get(metaKey(it.id))?.kai ?? it.baseKai) === "その他" && !sugs.has(sugKey(it.id))).length;
  const none = all.map((it) => sugs.get(sugKey(it.id))).filter((g, i) => g && (!g.kai || g.kai === "その他") && (metas.get(metaKey(all[i].id))?.kai ?? all[i].baseKai) === "その他") as Sug[];
  counts.sug_none = none.length;
  counts.sug_none_no_transcript = none.filter((g) => g.why.startsWith(NO_TRANSCRIPT)).length;
  counts.sug_none_title = none.filter((g) => g.why.startsWith("題名からも決められない")).length;
  counts.sug_from_title = all.filter((it) => sugs.get(sugKey(it.id))?.why.startsWith(FROM_TITLE)).length;
  counts.sug_none_ai_failed = none.filter((g) => g.why.startsWith("AI が答えなかった")).length;
  counts.sug_none_other = none.length - counts.sug_none_no_transcript - counts.sug_none_ai_failed - counts.sug_none_title;
  took.all = Date.now() - t0;
  return { ok: true, total: rows.length, counts, short_link_ready: shortOk, rows, took_ms: took };
}

async function findItem(env: ArchiveEnv, id: string): Promise<Item | null> {
  return (await items(env)).find((x) => x.id === id) ?? null;
}

/* ------------------------------------------------------------------ */
/* 共有リンク                                                          */
/* ------------------------------------------------------------------ */

export async function shareIssue(env: ArchiveEnv, id: string): Promise<object> {
  const it = await findItem(env, String(id ?? ""));
  if (!it) return { ok: false, error: "not_found", note: "id は棚の一覧の id をそのまま渡す" };
  if (!it.playable) return { ok: false, error: "no_video", note: "この録画には見る画面で流せる動画がありません（音声だけなど）" };
  const shortOk = await shortHostOk(env.STORE);
  const had = await shareOf(env, it);
  if (had) {
    if (await ensureShort(env.STORE, had)) await env.STORE.put(tKey(had.token), JSON.stringify(had));
    return { ok: true, created: false, link: linkFor(had, shortOk), state: shareView(had, shortOk)?.state };
  }
  const metas = await readJson<Meta>(env.STORE, metaKey(it.id));
  const token = newToken();
  const rec: ShareRec = {
    token,
    ...recRef(it),
    title: (!it.managed && metas?.title) || it.baseTitle || "録画",
    createdAt: new Date().toISOString(),
    views: 0,
  };
  await ensureShort(env.STORE, rec);
  await env.STORE.put(tKey(token), JSON.stringify(rec));
  await env.STORE.put(it.shareIndex, token);
  return { ok: true, created: true, link: linkFor(rec, shortOk) };
}

export async function shareSet(env: ArchiveEnv, id: string, opts: { stopped?: boolean; expires?: string | null }): Promise<object> {
  const it = await findItem(env, String(id ?? ""));
  if (!it) return { ok: false, error: "not_found" };
  const rec = await shareOf(env, it);
  if (!rec) return { ok: false, error: "no_link", note: "先にリンクを発行する（shareIssue）" };
  if (opts.stopped !== undefined) rec.stopped = opts.stopped || undefined;
  if (opts.expires !== undefined) {
    const e = (opts.expires ?? "").trim();
    if (e && !/^\d{4}-\d{2}-\d{2}$/.test(e)) return { ok: false, error: "bad_date", note: "期限は YYYY-MM-DD" };
    rec.expires = e || undefined;
  }
  await env.STORE.put(tKey(rec.token), JSON.stringify(rec));
  return { ok: true, share: shareView(rec, await shortHostOk(env.STORE)) };
}

/* ------------------------------------------------------------------ */
/* 名前と会の種類                                                      */
/* ------------------------------------------------------------------ */

async function knownLabels(env: ArchiveEnv): Promise<string[]> {
  const metas = await listJsonCached<Meta>(env.STORE, "shelf/meta/");
  return [...new Set([...metas.values()].flatMap((m) => m.labels ?? []))];
}

/**
 * 第34版（2026-11-13 Naoki「録画の名前を変えたい」→ 作る前の 1 枚に OK 15:14）：
 * 管理シートに行がある録画も、マーケくんの「録画」で名前を変えられる。正本はシートの E 列のままで、そこへ書き戻す。
 * R2・YouTube・保管の記録は、5 分ごとの処理（rename.ts の syncNames）が E 列を読んでそろえる。
 * writeSheetTitle は index.ts から差し込む（Google の鍵まわりを shelf.ts に持たないため）。返り値は失敗の理由か null
 */
export type WriteSheetTitle = (jobKey: string, title: string) => Promise<string | null>;

async function managedJobKey(env: ArchiveEnv, it: Item): Promise<string | null> {
  if (it.kind === "new") return jobKeyOf(it.id);
  if (it.kind === "legacy") {
    const r = await readJson<LegacyRec>(env.STORE, recKey(it.id));
    return r?.match?.jobRecId ? jobKeyOf(r.match.jobRecId) : null;
  }
  return null;
}

export async function metaSet(
  env: ArchiveEnv,
  list: { id: string; title?: string; kai?: string; labels_add?: string[]; labels_remove?: string[] }[],
  writeSheetTitle?: WriteSheetTitle,
): Promise<object> {
  const all = new Map((await items(env)).map((x) => [x.id, x]));
  const known = await knownLabels(env);
  const done: string[] = [];
  const refused: { id: string; why: string }[] = [];
  for (const m of (list ?? []).slice(0, 600)) {
    const it = all.get(String(m.id ?? ""));
    if (!it) {
      refused.push({ id: String(m.id), why: "見つからない" });
      continue;
    }
    if (m.kai !== undefined && !(KAIS as readonly string[]).includes(m.kai)) {
      refused.push({ id: it.id, why: "会の種類は セミナー・打ち合わせ・個別相談・Zoom添削・その他 のどれか" });
      continue;
    }
    const title = (m.title ?? "").replace(/[\r\n\t]+/g, " ").trim().slice(0, 120);
    let sheetTitle = false;
    if (m.title !== undefined && it.managed) {
      if (!title) {
        refused.push({ id: it.id, why: "名前を空にはできません" });
        continue;
      }
      if (title !== it.baseTitle) {
        const jk = await managedJobKey(env, it);
        const why = !writeSheetTitle ? "管理シートへ書く口がありません" : !jk ? "管理シートの行が見つかりません" : await writeSheetTitle(jk, title);
        if (why) {
          refused.push({ id: it.id, why: `管理シートの E 列へ書けませんでした（${why}）` });
          continue;
        }
        sheetTitle = true;
      }
    }
    const cur = (await readJson<Meta>(env.STORE, metaKey(it.id))) ?? { updatedAt: "" };
    if (m.kai !== undefined) cur.kai = m.kai as Kai;
    if (m.title !== undefined && !it.managed) cur.title = title || undefined;
    if (Array.isArray(m.labels_add) || Array.isArray(m.labels_remove)) {
      let ls = cur.labels ?? [];
      for (const raw of (m.labels_add ?? []).slice(0, 20)) {
        const l = canonLabel(String(raw ?? ""), known);
        if (!l) continue;
        if (!known.includes(l)) known.push(l);
        if (!ls.some((x) => labelKey(x) === labelKey(l))) ls = [...ls, l];
      }
      const rm = new Set((m.labels_remove ?? []).map((x) => labelKey(String(x ?? ""))));
      ls = ls.filter((x) => !rm.has(labelKey(x)));
      cur.labels = ls.length ? ls : undefined;
    }
    cur.updatedAt = new Date().toISOString();
    await env.STORE.put(metaKey(it.id), JSON.stringify(cur));
    // リンクの題名もそろえる（見る画面の題名）
    const rec = await shareOf(env, it);
    if (rec && m.title !== undefined && title && rec.title !== title) {
      rec.title = title;
      await env.STORE.put(tKey(rec.token), JSON.stringify(rec));
    }
    // 管理シートへ書いた名前は、5 分ごとの処理を待たずに棚の一覧へも出す（処理が作り直すと同じ名前になる）
    if (sheetTitle) {
      const c = await readJson<{ at: string; items: Item[] }>(env.STORE, ITEMS_KEY);
      const hit = c?.items.find((x) => x.id === it.id);
      if (c && hit) {
        hit.baseTitle = title;
        await env.STORE.put(ITEMS_KEY, JSON.stringify(c));
      }
      it.baseTitle = title;
    }
    done.push(it.id);
  }
  return { ok: refused.length === 0, done: done.length, refused };
}

/* ------------------------------------------------------------------ */
/* 「その他」の会の種類の案（AI）                                       */
/* ------------------------------------------------------------------ */

const SUG_MODEL = "@cf/openai/gpt-oss-120b"; // 名前付け（archive.ts）と同じ

async function transcriptOf(env: ArchiveEnv, it: Item): Promise<string | null> {
  let key: string | null = null;
  if (it.kind === "upload") return null; // 手で上げたものは文字起こしが無い（便 C）
  if (it.kind === "legacy") {
    const r = await readJson<LegacyRec>(env.STORE, recKey(it.id));
    key = r?.files.find((f) => f.type === "TRANSCRIPT" && f.r2Key)?.r2Key ?? null;
  } else {
    const j = await readJson<JobLike>(env.STORE, jobKeyOf(it.id));
    key = j?.r2Key ? j.r2Key.replace(/\.mp4$/i, ".vtt") : null;
  }
  if (!key) return null;
  const o = await env.STORE.get(key);
  if (!o) return null;
  const lines = (await o.text())
    .replace(/\r/g, "")
    .split("\n")
    .filter((l) => l.trim() && !/^WEBVTT/.test(l) && !/^\d+$/.test(l.trim()) && !l.includes("-->"));
  // 話者を数えるために「名前:」は残すが、名前そのものは A・B… に置き換える
  const who = new Map<string, string>();
  const body = lines
    .map((l) => {
      const m = l.match(/^([^:：]{1,30})[:：]\s*(.*)$/);
      if (!m) return l;
      if (!who.has(m[1])) who.set(m[1], `話者${String.fromCharCode(65 + (who.size % 26))}`);
      return `${who.get(m[1])}: ${m[2]}`;
    })
    .join("\n");
  return `話者の数：${who.size}\n` + body.slice(0, 6000);
}

/** 「その他」でまだ案の無い録画に、会の種類の案を付ける（1 回に多くて limit 本） */
const KAI_GUIDE =
  "選べるのは セミナー（講師が複数の参加者に教える）・打ち合わせ（仕事の相談や会議）・個別相談（1 対 1 で相手の悩みを聞く）・Zoom添削（相手の文章や投稿を直す）・その他 のどれか。" +
  "答えは JSON だけ：{\"kai\":\"…\",\"why\":\"30 文字以内の理由\"}。理由に人の名前を書かない。";

/** 文字起こしが無くて止まった案は、題名から読み直す（2026-11-06 Naoki OK 17:38） */
const NO_TRANSCRIPT = "文字起こしが無い";
export const FROM_TITLE = "題名から：";

async function askKai(env: ArchiveEnv, instructions: string, input: string): Promise<{ kai: Kai | null; why: string }> {
  const res = await (env.AI as Ai).run(SUG_MODEL as keyof AiModels, { instructions, input, reasoning: { effort: "low" } } as never);
  const parsed = parseJson(outputText(res));
  if (!parsed) throw new Error("AI の答えが JSON で読めなかった");
  const j = parsed as { kai?: string; why?: string };
  const kai = (KAIS as readonly string[]).includes(j.kai ?? "") ? (j.kai as Kai) : null;
  const why = String(j.why ?? "").replace(/[\r\n]/g, " ").slice(0, 40);
  return { kai, why: /(さん|様|さま)/.test(why) ? "" : why };
}

export async function suggestKai(env: ArchiveEnv, limit = 8): Promise<object> {
  if (!env.AI) return { ok: false, error: "no_ai" };
  const metas = await listJsonCached<Meta>(env.STORE, "shelf/meta/");
  const sugs = await listJsonCached<Sug>(env.STORE, "shelf/sug/");
  // 新しい録画から読む（使う見込みが高く、古い録画は文字起こしが無いことが多いため）。文字起こしが無くて止まったものも読み直す
  const todo = (await items(env))
    .filter((it) => {
      if ((metas.get(metaKey(it.id))?.kai ?? it.baseKai) !== "その他") return false;
      return !sugs.has(sugKey(it.id));
    })
    .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  const n = Math.max(1, Math.min(20, Math.floor(limit)));
  let made = 0;
  let none = 0;
  for (const it of todo.slice(0, n)) {
    const text = await transcriptOf(env, it);
    const title = ((!it.managed && metas.get(metaKey(it.id))?.title) || it.baseTitle || "").trim();
    let sug: Sug;
    try {
      if (text) {
        const r = await askKai(env, "Zoom の録画の文字起こしを読み、会の種類を 1 つ選ぶ。" + KAI_GUIDE, text);
        sug = { ...r, at: new Date().toISOString() };
      } else {
        // 2026-11-06 18:06：題名から読む方式は打ち切った（18 本読み直して案が出たのは 3 本・止める条件に当たった）。
        // 文字起こしが無い録画は案を出さず、棚の月別・ラベル・詳細の窓で手で整える
        void title;
        sug = { kai: null, why: NO_TRANSCRIPT, at: new Date().toISOString() };
      }
    } catch (e) {
      sug = { kai: null, why: `AI が答えなかった：${e instanceof Error ? e.message.slice(0, 120) : String(e)}`, at: new Date().toISOString() };
    }
    if (sug.kai && sug.kai !== "その他") made++;
    else none++;
    await env.STORE.put(sugKey(it.id), JSON.stringify(sug));
  }
  return { ok: true, looked: Math.min(n, todo.length), suggested: made, no_suggestion: none, remaining: Math.max(0, todo.length - n) };
}

/* ------------------------------------------------------------------ */
/* サムネの言葉（第39版・2026-11-15 Naoki OK：型 A「帯」に流し込む）     */
/*   ・AI（名前付けと同じ Workers AI）が文字起こしから「大きな一言」と     */
/*     「補足」を作り、shelf/meta/ の thumb に置く。Naoki の手は 0 回       */
/*   ・文字起こしが無い録画は題名の話題の部分から作る（AI を使わない）     */
/*   ・手で編集したもの（by: hand）は自動で上書きしない                     */
/*   ・絵は画像にせず、言葉だけを持つ。型はマーケくんの画面が毎回描く       */
/* ------------------------------------------------------------------ */

const THUMB_BIG_MAX = 16;
const THUMB_SUB_MAX = 24;
const THUMB_GUIDE =
  "Zoom の録画の文字起こしを読み、動画のサムネイルに載せる言葉を作る。" +
  "big は見た人が中身を一目で分かる大きな一言（日本語で 6〜14 文字・名詞止めか言い切り・記号や絵文字なし）。" +
  "sub は big を補う小さな説明（日本語で 10〜20 文字・必ず 20 文字以内で言い切る）。" +
  "誇張しない（大改革・激変・復活・最強・必見のような大げさな言葉を使わない）・数字を作らない・人の名前と会社名を書かない。" +
  "答えは JSON だけ：{\"big\":\"…\",\"sub\":\"…\"}";

function cleanThumb(s: unknown, max: number): string {
  const t = [...String(s ?? "").replace(/[\r\n\t]/g, " ").replace(/\s+/g, " ").replace(/^["「『]|["」』]$/g, "").trim()];
  if (t.length <= max) return t.join("");
  // 長すぎるときは途中で切らない：区切り（、・／ 空白）の手前までで言い切れればそこまで、無理なら空（第40版）
  const head = t.slice(0, max);
  const cut = Math.max(head.lastIndexOf("、"), head.lastIndexOf("・"), head.lastIndexOf("／"), head.lastIndexOf(" "));
  return cut >= Math.floor(max / 2) ? head.slice(0, cut).join("") : "";
}

/** 題名「日付｜会の種類｜話題」から話題の部分を取る（AI を使わない戻り先） */
export function thumbFromTitle(title: string): { big: string; sub: string } {
  const parts = String(title ?? "").split(/[｜|]/).map((s) => s.trim()).filter(Boolean);
  const topic = parts.filter((p) => !/^\d{4}[-/.]\d{1,2}[-/.]\d{1,2}$/.test(p) && !(KAIS as readonly string[]).includes(p)).pop() ?? "録画";
  return { big: cleanThumb(topic, THUMB_BIG_MAX), sub: "" };
}

/* 第41版（2026-11-15）：言葉は録画ごとの shelf/meta/ ではなく 1 つの索引 shelf/thumbs.json に置く。
 *   meta に置くと meta のファイルが全部の録画の数（500 超）に増え、棚の一覧が毎回それを 1 つずつ読んで重くなり、
 *   AI から一覧が読めなくなった（「B につながりませんでした」）。前の版で meta に入れた言葉は少しずつ索引へ移し、
 *   言葉しか持っていない meta は消して、meta の数を元に戻す */
const THUMBS_KEY = "shelf/thumbs.json";
const MIGRATE_PER_RUN = 150;

async function readThumbs(env: ArchiveEnv): Promise<Record<string, Thumb>> {
  return (await readJson<Record<string, Thumb>>(env.STORE, THUMBS_KEY)) ?? {};
}
/** 書く直前に読み直して、変えた分だけを重ねる（5 分ごとの処理と手の編集が重なっても消さないため） */
async function patchThumbs(env: ArchiveEnv, patch: Record<string, Thumb | null>): Promise<Record<string, Thumb>> {
  const cur = await readThumbs(env);
  for (const [id, t] of Object.entries(patch)) {
    if (t) cur[id] = t;
    else delete cur[id];
  }
  await env.STORE.put(THUMBS_KEY, JSON.stringify(cur));
  return cur;
}
export async function thumbMap(env: ArchiveEnv): Promise<Record<string, Thumb>> {
  return readThumbs(env);
}

/** 前の版で meta に入れた言葉を索引へ移す（1 回に MIGRATE_PER_RUN 件まで） */
async function migrateMetaThumbs(env: ArchiveEnv): Promise<number> {
  const keys = [...(await listKeys(env.STORE, "shelf/meta/"))];
  if (!keys.length) return 0;
  const idOf = new Map((await items(env)).map((it) => [metaKey(it.id), it.id]));
  const moved: Record<string, Thumb> = {};
  const toDelete: string[] = [];
  const toRewrite: [string, Meta][] = [];
  // 読むのは 1 回に 400 件まで、移すのは MIGRATE_PER_RUN 件まで（言葉を持たない meta だけが先に並んでも止まらないため）
  for (let i = 0; i < keys.length && i < 400 && Object.keys(moved).length < MIGRATE_PER_RUN; i += 50) {
    const batch = keys.slice(i, i + 50);
    const got = await Promise.all(batch.map(async (k) => [k, await readJson<Meta>(env.STORE, k)] as const));
    for (const [k, m] of got) {
      const id = idOf.get(k);
      if (!m?.thumb || !id) continue;
      moved[id] = m.thumb;
      delete m.thumb;
      const rest = Object.keys(m).filter((x) => x !== "updatedAt");
      if (!rest.length) toDelete.push(k);
      else toRewrite.push([k, m]);
    }
  }
  if (!Object.keys(moved).length) return 0;
  const cur = await readThumbs(env);
  for (const [id, t] of Object.entries(moved)) if (!cur[id]) cur[id] = t;
  await env.STORE.put(THUMBS_KEY, JSON.stringify(cur));
  await Promise.all([...toDelete.map((k) => env.STORE.delete(k)), ...toRewrite.map(([k, m]) => env.STORE.put(k, JSON.stringify(m)))]);
  return Object.keys(moved).length;
}

/** サムネの言葉の無い録画に、新しい順に少しずつ付ける（5 分ごとの処理から） */
export async function suggestThumbs(env: ArchiveEnv, limit = 6): Promise<{ ok: true; looked: number; ai: number; title: number; failed: number; remaining: number; migrated: number }> {
  const migrated = await migrateMetaThumbs(env);
  const map = await readThumbs(env);
  const all = await items(env);
  const todo = all
    .filter((it) => { const t = map[it.id]; return !t || (t.by === "ai" && (t.v ?? 1) < THUMB_V); })
    .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  const n = Math.max(1, Math.min(20, Math.floor(limit)));
  const res = { ok: true as const, looked: 0, ai: 0, title: 0, failed: 0, remaining: Math.max(0, todo.length - n), migrated };
  const patch: Record<string, Thumb> = {};
  for (const it of todo.slice(0, n)) {
    res.looked++;
    const meta = it.managed ? null : await readJson<Meta>(env.STORE, metaKey(it.id));
    const title = ((!it.managed && meta?.title) || it.baseTitle || "").trim();
    let thumb: Thumb | null = null;
    const text = env.AI ? await transcriptOf(env, it) : null;
    if (text) {
      try {
        const r = await (env.AI as Ai).run(SUG_MODEL as keyof AiModels, { instructions: THUMB_GUIDE, input: `題名：${title}\n\n${text}`, reasoning: { effort: "low" } } as never);
        const j = parseJson(outputText(r)) as { big?: string; sub?: string } | null;
        const big = cleanThumb(j?.big, THUMB_BIG_MAX);
        const sub = cleanThumb(j?.sub, THUMB_SUB_MAX);
        if (big && !/(さん|様|さま)/.test(big + sub)) thumb = { big, sub, by: "ai", at: new Date().toISOString(), v: THUMB_V };
      } catch {
        res.failed++;
      }
    }
    if (!thumb) {
      thumb = { ...thumbFromTitle(title), by: "title", at: new Date().toISOString() };
      res.title++;
    } else res.ai++;
    patch[it.id] = thumb;
  }
  if (Object.keys(patch).length) {
    // 書く直前に読み直し、その間に手で編集されたものは触らない
    const cur = await readThumbs(env);
    for (const [id, t] of Object.entries(patch)) {
      const c = cur[id];
      if (!c || (c.by === "ai" && (c.v ?? 1) < THUMB_V)) cur[id] = t;
    }
    await env.STORE.put(THUMBS_KEY, JSON.stringify(cur));
  }
  return res;
}

/** サムネの言葉を手で編集する（空にすると自動の言葉に戻す＝次の 5 分ごとの処理で作り直す） */
export async function thumbSet(env: ArchiveEnv, id: string, t: { big?: string; sub?: string }): Promise<object> {
  const it = await findItem(env, String(id ?? ""));
  if (!it) return { ok: false, error: "not_found" };
  const big = cleanThumb(t?.big, THUMB_BIG_MAX);
  const sub = cleanThumb(t?.sub, THUMB_SUB_MAX);
  const next: Thumb | null = big ? { big, sub, by: "hand", at: new Date().toISOString() } : null;
  await patchThumbs(env, { [it.id]: next });
  // 前の版で meta に残っている言葉も外す（索引と食い違わないため）
  const m = await readJson<Meta>(env.STORE, metaKey(it.id));
  if (m?.thumb) { delete m.thumb; await env.STORE.put(metaKey(it.id), JSON.stringify(m)); }
  return { ok: true, thumb: next };
}

/** 会員サイトの一覧に出すサムネの言葉（録画の番号ごと・読むだけ） */
export async function thumbsOf(env: ArchiveEnv, ids: string[]): Promise<object> {
  const want = [...new Set((ids ?? []).map((x) => String(x ?? "")).filter(Boolean))].slice(0, 500);
  if (!want.length) return { ok: true, thumbs: {} };
  const all = new Map((await items(env)).map((x) => [x.id, x]));
  const map = await readThumbs(env);
  const out: Record<string, { big: string; sub: string; kai: string; date: string }> = {};
  await Promise.all(want.map(async (id) => {
    const it = all.get(id);
    if (!it) return;
    const m = await readJson<Meta>(env.STORE, metaKey(id));
    const title = ((!it.managed && m?.title) || it.baseTitle || "").trim();
    const t = map[id] ?? m?.thumb ?? { ...thumbFromTitle(title), by: "title" as const, at: "" };
    out[id] = { big: t.big, sub: t.sub, kai: m?.kai ?? it.baseKai, date: it.date };
  }));
  return { ok: true, thumbs: out };
}

/* ------------------------------------------------------------------ */
/* ラベルを整える（名前を変える・削除。付いている録画すべてに効く）     */
/* ------------------------------------------------------------------ */

export async function labelsEdit(env: ArchiveEnv, opts: { action: "rename" | "delete"; from: string; to?: string }): Promise<object> {
  const from = labelKey(String(opts?.from ?? ""));
  if (!from) return { ok: false, error: "from_required" };
  const metas = await listJsonCached<Meta>(env.STORE, "shelf/meta/");
  const known = [...new Set([...metas.values()].flatMap((m) => m.labels ?? []))];
  let to = "";
  if (opts.action === "rename") {
    to = canonLabel(String(opts.to ?? ""), known.filter((k) => labelKey(k) !== from));
    if (!to) return { ok: false, error: "to_required" };
  } else if (opts.action !== "delete") return { ok: false, error: "bad_action" };
  let changed = 0;
  for (const [key, m] of metas) {
    if (!(m.labels ?? []).some((l) => labelKey(l) === from)) continue;
    let ls = (m.labels ?? []).filter((l) => labelKey(l) !== from);
    if (to && !ls.some((l) => labelKey(l) === labelKey(to))) ls = [...ls, to];
    m.labels = ls.length ? ls : undefined;
    m.updatedAt = new Date().toISOString();
    await env.STORE.put(key, JSON.stringify(m));
    changed++;
  }
  return { ok: true, action: opts.action, to: to || null, changed };
}

/* ------------------------------------------------------------------ */
/* 会員サイトの中で流す（第30版・便B）                                  */
/* 共有リンクとは別の道。止める・期限は共有リンクだけに効く。             */
/* 誰が見てよいかはマーケくん（会員サイト）がログインと権利で確かめてから呼ぶ */
/* ------------------------------------------------------------------ */

async function memberMedia(env: ArchiveEnv, id: string) {
  const it = await findItem(env, String(id ?? ""));
  if (!it || !it.playable) return null;
  const rec = recRef(it) as ShareRec;
  const media = await mediaFor(env, rec);
  if (!media) return null;
  const metas = await readJson<Meta>(env.STORE, metaKey(it.id));
  return { it, media, title: (!it.managed && metas?.title) || it.baseTitle || "録画" };
}

/** 会員サイトの見る画面（リンクのコピーは出さない）。videoSrc はマーケくんの映像の住所 */
export async function memberPage(env: ArchiveEnv, id: string, videoSrc: string, title?: string): Promise<{ ok: true; html: string; title: string } | { ok: false; error: string }> {
  const m = await memberMedia(env, id);
  if (!m) return { ok: false, error: "not_found" };
  const { summary, chapters } = parseDescription(m.media.description);
  const t = String(title || "").trim() || m.title;
  const html = playerHtml({
    title: t,
    date: m.media.date,
    videoSrc: String(videoSrc || ""),
    shareUrl: "",
    key: "m-" + m.it.id.slice(0, 16),
    summary,
    chapters,
    cues: await playerCues(env, m.media.vttKey),
    clean: await playerClean(env, m.media.cleanKey),
    hideShare: true,
  });
  return { ok: true, html, title: t };
}

/** 第31版：会員サイトの見る画面（マーケくんが自分の画面で組む）に渡す中身。映像の置き場はマーケくんが合言葉に入れる */
export async function memberData(env: ArchiveEnv, id: string): Promise<object> {
  const m = await memberMedia(env, id);
  if (!m) return { ok: false, error: "not_found" };
  const { summary, chapters } = parseDescription(m.media.description);
  return { ok: true, id: m.it.id, title: m.title, date: m.media.date ?? m.it.date, minutes: m.it.minutes, summary, chapters, cues: await playerCues(env, m.media.vttKey), clean: await playerClean(env, m.media.cleanKey), video_key: m.media.videoKey };
}

/** 第31版：置き場を指して流す（棚の一覧を読まない）。mp4 だけ */
export async function memberStream(env: ArchiveEnv, key: string, range?: string | null, method?: string): Promise<Response> {
  const k = String(key ?? "");
  // 第32版：手で上げたもの（upload/files/）は mp4 以外の動画・音声もある
  const okExt = /\.mp4$/i.test(k) || (k.startsWith("upload/files/") && /\.(m4v|mov|webm|m4a|mp3|wav)$/i.test(k));
  if (!okExt || k.includes("..") || k.startsWith("/") || k.startsWith("share/") || k.startsWith("shelf/") || k.startsWith("config/")) return new Response("", { status: 404 });
  const headers: Record<string, string> = {};
  if (range) headers.range = String(range);
  return streamVideo(new Request("https://member.local/video", { method: method === "HEAD" ? "HEAD" : "GET", headers }), env, k);
}

/**
 * 第57版（2026-12-01 Naoki「録画した素材の文字起こしだけ欲しい」）：文字起こしだけを返す。
 * 見る画面と同じ形（話者は シアニン／参加者 n に伏せる）。整えた版があれば clean に段落で入る。
 * 音声だけの録画も、文字起こしがあれば返す（見る画面の可否とは別）。手で上げたものは文字起こしが無い
 */
export async function transcriptFor(env: ArchiveEnv, id: string): Promise<object> {
  const it = await findItem(env, String(id ?? ""));
  if (!it) return { ok: false, error: "not_found" };
  let vttKey: string | null = null;
  if (it.kind === "legacy") {
    const r = await readJson<LegacyRec>(env.STORE, recKey(it.id));
    vttKey = r?.files.find((f) => f.type === "TRANSCRIPT" && f.r2Done && f.r2Key)?.r2Key ?? null;
  } else if (it.kind === "new") {
    const j = await readJson<JobLike>(env.STORE, jobKeyOf(it.id));
    vttKey = j?.r2Key ? j.r2Key.replace(/\.mp4$/i, ".vtt") : null;
  }
  const ck = it.kind === "upload" ? null : cleanKey(it.id);
  const [meta, cues, clean] = await Promise.all([readJson<Meta>(env.STORE, metaKey(it.id)), playerCues(env, vttKey), playerClean(env, ck)]);
  const title = (!it.managed && meta?.title) || it.baseTitle || "録画";
  return { ok: true, id: it.id, title, date: it.date, cues, clean };
}

/** 会員サイトに入れるときに写す中身（名前・要約・目次・長さ） */
export async function memberInfo(env: ArchiveEnv, id: string): Promise<object> {
  const m = await memberMedia(env, id);
  if (!m) return { ok: false, error: "not_found" };
  const { summary, chapters } = parseDescription(m.media.description);
  const at = (t: number) => { const h = Math.floor(t / 3600), mm = Math.floor((t % 3600) / 60), ss = Math.floor(t % 60); return (h ? `${h}:${String(mm).padStart(2, "0")}` : String(mm)) + ":" + String(ss).padStart(2, "0"); };
  return { ok: true, id: m.it.id, title: m.title, summary, toc: chapters.map((c) => ({ at: at(c.t), label: c.name })), minutes: m.it.minutes };
}

/** 会員サイトの映像（Range つき）。range は届いた Range ヘッダーのまま */
export async function memberVideo(env: ArchiveEnv, id: string, range?: string | null, method?: string): Promise<Response> {
  const m = await memberMedia(env, id);
  if (!m) return new Response("録画が見つかりません。", { status: 404 });
  const headers: Record<string, string> = {};
  if (range) headers.range = String(range);
  return streamVideo(new Request("https://member.local/video", { method: method === "HEAD" ? "HEAD" : "GET", headers }), env, m.media.videoKey);
}

/* ------------------------------------------------------------------ */
/* 毎週の確認（第38版・2026-11-15 Naoki OK 10:23）                      */
/*   直近 N 日に録った録画ごとに、2 か所にそろったかを見る（読むだけ）     */
/*   ・R2（原本）とドライブ（写し）は全部の録画に要る                     */
/*   ・YouTube はスイッチがオンの録画だけ要る                             */
/*   ・Zoom はゴミ箱へ移した印だけ見る（ゴミ箱の 30 日は Zoom 側で戻せる）  */
/* ------------------------------------------------------------------ */

interface WeeklyJob extends JobLike {
  driveDone?: boolean;
  zoomDeletedAt?: string;
  lastError?: string;
  updatedAt?: string;
}

export interface WeeklyRow {
  id: string;
  date: string;
  title: string;
  kai: string;
  r2: boolean;
  drive: boolean;
  youtube_wanted: boolean;
  youtube: boolean;
  zoom_trashed: boolean;
  /** そろった／待ち（録って 1 日以内で失敗なし）／欠け */
  state: "ok" | "wait" | "missing";
  missing: string[];
  error: string | null;
}

/** 待ちとみなす長さ（録画の取り込みと YouTube への送り出しは 1 時間ごとに少しずつ進むため） */
const WEEKLY_WAIT_MS = 24 * 3600 * 1000;

export async function weeklyCheck(env: ArchiveEnv, days = 7): Promise<{ ok: true; since: string; until: string; total: number; counts: Record<WeeklyRow["state"], number>; rows: WeeklyRow[] }> {
  const n = Math.max(1, Math.min(31, Math.floor(days)));
  const until = todayJst();
  const since = new Date(Date.parse(`${until}T00:00:00+09:00`) - (n - 1) * 86400000 + 9 * 3600000).toISOString().slice(0, 10);
  // 第57版：控えつきで読む（変わったものだけ読み直す）
  const [jobs, metas] = await Promise.all([listJsonCached<WeeklyJob>(env.STORE, "job/"), listJsonCached<Meta>(env.STORE, "shelf/meta/")]);
  const rows: WeeklyRow[] = [];
  for (const [, j] of jobs) {
    if (!j.recId || !j.date || j.date < since) continue;
    if (j.r2DeletedAt) continue; // 探す・消す道具で要らないと決めて消した録画は数えない
    const meta = metas.get(metaKey(j.recId));
    const kai = meta?.kai ?? j.naming?.kai ?? "その他";
    const route = routeView({ kind: "new", date: j.date, youtube: !!j.youtubeUrl }, kai, meta);
    const missing: string[] = [];
    if (!j.r2Done) missing.push("R2");
    if (!j.driveDone) missing.push("ドライブ");
    if (route.youtube && !j.youtubeUrl) missing.push("YouTube");
    const fresh = Date.now() - Date.parse(`${j.date}T23:59:59+09:00`) < WEEKLY_WAIT_MS;
    const state: WeeklyRow["state"] = !missing.length ? "ok" : fresh && !j.lastError ? "wait" : "missing";
    rows.push({
      id: j.recId,
      date: j.date,
      title: (meta?.title || j.naming?.title || j.title || `${j.date}｜${kai}｜録画`).slice(0, 120),
      kai,
      r2: !!j.r2Done,
      drive: !!j.driveDone,
      youtube_wanted: route.youtube,
      youtube: !!j.youtubeUrl,
      zoom_trashed: !!j.zoomDeletedAt,
      state,
      missing,
      error: j.lastError ? String(j.lastError).slice(0, 300) : null,
    });
  }
  rows.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  const counts = { ok: 0, wait: 0, missing: 0 };
  for (const r of rows) counts[r.state]++;
  return { ok: true, since, until, total: rows.length, counts, rows };
}
