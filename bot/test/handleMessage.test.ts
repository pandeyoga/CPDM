import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleMessage, retryPending, tanyaTertunda, type HandleDeps } from "../src/app/handleMessage.js";
import { buildLedger } from "../src/domain/ledger.js";
import {
  msgAckAtribusi, msgAckKoreksi, msgAckPerintah, msgDiproses, msgFormatKoreksi, msgGambarHilang, msgKirimUlang, msgKoreksiTanpaPlatform,
  msgMintaRiwayat, msgSiapa,
} from "../src/domain/messages.js";
import { jakartaDateTime } from "../src/domain/time.js";
import type { ExtractResult, PlatformReading, Settings } from "../src/domain/types.js";
import { openDb, type Db, type OutboxOp } from "../src/infra/db.js";
import { SheetsGateway, type SheetOp } from "../src/infra/sheets.js";
import type { Incoming } from "../src/infra/waha.js";

const GROUP = "120363000000000000@g.us";
const WA = { Brando: "628111111111@c.us", Vanna: "628222222222@c.us", asing: "628999000000@c.us" };

const settings: Settings = {
  teamTarget: { "2026-11": 60_000_000 }, jadwalAktif: false, liveMulai: "09:00", liveSelesai: "22:00",
  jamPagi: "08:00", jamRekap: "22:30", maxGapMenit: 240, maxPesanPerHari: 6,
  hosts: [{ name: "Brando", waId: WA.Brando }, { name: "Vanna", waId: WA.Vanna }, { name: "Linda" }, { name: "Maya" }, { name: "Lisa" }],
  ownerWaId: "628000000000@c.us", ownerEmail: "owner@example.com",
};

const kosong = {
  pesanan: null, penontonMasuk: null, komentar: null, keranjang: null, impresi: null, pengikutBaru: null,
  penontonAktif: null, rataNontonDetik: null, durasiDetik: null,
};
const tiktok = (omzet: number, over: Partial<PlatformReading> = {}): PlatformReading => ({
  ...kosong, platform: "tiktok", screen: "berjalan", omzet: { value: omzet, rounded: true },
  pesanan: { value: 7, rounded: false }, ...over,
});
const shopee = (omzet: number, over: Partial<PlatformReading> = {}): PlatformReading => ({
  ...kosong, platform: "shopee", screen: "berjalan", omzet: { value: omzet, rounded: false },
  pesanan: { value: 13, rounded: false }, ...over,
});
const ok = (...readings: PlatformReading[]): ExtractResult => ({ ok: true, readings });

const jam = (hm: string, detik = 0): Date => new Date(jakartaDateTime("2026-11-20", hm).getTime() + detik * 1000);

let seq = 0;
function img(text: string, ts: Date, over: Partial<Incoming> = {}): Incoming {
  const id = `false_${GROUP}_3EB0IMG${++seq}_${WA.Brando}`;
  return {
    id, chatId: GROUP, from: WA.Brando, ts, text, hasImage: true, mediaUrl: `http://localhost:3000/api/files/${seq}.jpg`,
    mime: "image/jpeg", ...over,
  };
}
function txt(text: string, ts: Date, over: Partial<Incoming> = {}): Incoming {
  return { id: `false_${GROUP}_3EB0TXT${++seq}_${WA.Brando}`, chatId: GROUP, from: WA.Brando, ts, text, hasImage: false, ...over };
}

interface Sent { chatId: string; text: string; replyTo: string | undefined; mentions: string[] | undefined; id: string }

const dirs: string[] = [];
const dbs: Db[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const d of dbs.splice(0)) d.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "handle-test-"));
  dirs.push(dir);
  const dbPath = join(dir, "bot.sqlite");
  const db = openDb(dbPath);
  dbs.push(db);
  const sent: Sent[] = [];
  const gagal = { kirim: false, unduh: false, unduhMacet: false, tautanLama: false };
  const unduhan = { n: 0, urls: [] as string[], isi: null as Buffer | null };
  const ambilUlang: Array<[string, string]> = [];
  let n = 0;
  const waha = {
    async sendText(chatId: string, text: string, replyTo?: string, mentions?: string[]) {
      if (gagal.kirim) throw new Error("WAHA POST /api/sendText gagal: HTTP 500");
      // Id serialisasi seperti WAHA; balasan grup bisa merujuk id polos (3EB0BOTn) atau serialisasi.
      const id = `true_${GROUP}_3EB0BOT${++n}`;
      sent.push({ chatId, text, replyTo, mentions, id });
      return { id };
    },
    async download(url: string) {
      unduhan.n++;
      unduhan.urls.push(url);
      if (gagal.unduhMacet) return new Promise<never>(() => {}); // proses "mati" saat menunggu unduhan
      if (gagal.unduh) throw new Error("WAHA GET /api/files gagal: HTTP 502");
      if (gagal.tautanLama && !url.includes("segar")) throw new Error("WAHA GET /api/files gagal: HTTP 404");
      return { buf: unduhan.isi ?? Buffer.from(`gambar ${url}`), mime: "application/octet-stream" };
    },
    /** Tautan media segar dari WAHA (GET pesan menurut id). */
    async messageById(chatId: string, messageId: string): Promise<Incoming | null> {
      ambilUlang.push([chatId, messageId]);
      return {
        id: messageId, chatId, from: WA.Brando, ts: new Date(0), text: "", hasImage: true,
        mediaUrl: `http://localhost:3000/api/files/segar-${ambilUlang.length}.jpg`, mime: "image/jpeg",
      };
    },
  };
  const hasil: Array<ExtractResult | Error | Promise<ExtractResult>> = [];
  const extractor = {
    calls: 0,
    mimes: [] as string[],
    async extract(_buf: Buffer, mime: string): Promise<ExtractResult> {
      extractor.calls++;
      extractor.mimes.push(mime);
      const r = hasil.shift();
      if (r === undefined) throw new Error("extractor palsu kehabisan hasil");
      if (r instanceof Error) throw r;
      return r;
    },
  };
  let sekarang = jam("10:00");
  const maju = (menit: number): void => void (sekarang = new Date(sekarang.getTime() + menit * 60_000));
  const deps: HandleDeps = { config: { LIVE_GROUP_ID: GROUP }, db, waha, extractor, settings, dataDir: dir, now: () => sekarang };
  const ops = (): OutboxOp[] => db.outbox.next(100).map((i) => i.op);
  const terakhir = (): Sent => sent[sent.length - 1]!;
  const bukti = (m: Incoming): string => join(dir, "bukti", `${m.id}.jpg`);
  return { dir, dbPath, db, sent, gagal, unduhan, ambilUlang, hasil, extractor, deps, maju, ops, terakhir, bukti };
}

/** Sheets palsu: SheetsGateway asli dengan klien googleapis palsu; antrean di-flush lewat apply(). */
async function flushKeSheets(ops: OutboxOp[]): Promise<Array<{ range: string; values: unknown[][] }>> {
  const append: Array<{ range: string; values: unknown[][] }> = [];
  const sheets = {
    spreadsheets: { values: { append: async (p: { range: string; requestBody: { values: unknown[][] } }) => {
      append.push({ range: p.range, values: p.requestBody.values });
      return {};
    } } },
  };
  const gw = new SheetsGateway({ LIVE_SPREADSHEET_ID: "SS", BUKTI_FOLDER_ID: "F" }, { sheets: sheets as never, drive: {} as never });
  for (const op of ops) await gw.apply(op as SheetOp);
  return append;
}

const SERIAL_20_NOV = 46346; // 2026-11-20 sebagai serial tanggal Sheets

describe("handleMessage: gambar", () => {
  it("(a) foto bercaption Brando → 2 laporan dan 1 tanda terima memuat Brando", async () => {
    const t = setup();
    t.hasil.push(ok(shopee(1_317_034), tiktok(578_000)));
    const m = img("Brando", jam("10:00"));
    await handleMessage(m, t.deps);

    const reps = t.db.reports("2026-11");
    expect(reps.map((r) => r.reading.platform)).toEqual(["shopee", "tiktok"]);
    expect(reps.every((r) => r.host === "Brando" && r.messageId === m.id && !r.isMati)).toBe(true);
    expect(reps[0]?.receivedAt).toEqual(m.ts);
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]).toMatchObject({ chatId: GROUP, replyTo: m.id });
    expect(t.sent[0]?.text).toContain("Brando");
    expect(t.sent[0]?.text).toContain("Shopee +Rp1.317.034");
    expect(t.sent[0]?.text).toContain("TikTok +Rp578.000*");

    const path = join(t.dir, "bukti", `${m.id}.jpg`);
    expect(t.ops()).toEqual([{ type: "uploadBukti", messageId: m.id, path }]);
    expect(existsSync(path)).toBe(true);
  });

  it("(b) foto tanpa caption berisi layar live → msgSiapa; balasan Vanna → laporan atas nama Vanna tanpa dibaca ulang", async () => {
    const t = setup();
    t.hasil.push(ok(shopee(1_317_034)));
    const m = img("", jam("10:00"));
    await handleMessage(m, t.deps);
    t.maju(2); // pertanyaan ditunda 90 detik (menunggu foto album lain)
    await tanyaTertunda(t.deps);
    expect(t.sent).toEqual([expect.objectContaining({ text: msgSiapa(), replyTo: m.id })]);
    expect(t.extractor.calls).toBe(1); // diperiksa dulu: hanya layar data live yang ditanya
    expect(t.db.reports("2026-11")).toEqual([]);

    // Balasan WA merujuk id polos pesan bot.
    await handleMessage(txt("Vanna", jam("10:03"), { replyToId: "3EB0BOT1" }), t.deps);
    const reps = t.db.reports("2026-11");
    expect(reps).toHaveLength(1);
    expect(reps[0]).toMatchObject({ messageId: m.id, host: "Vanna", receivedAt: m.ts });
    expect(t.terakhir()).toMatchObject({ replyTo: m.id });
    expect(t.terakhir().text).toContain("Vanna");
    expect(t.db.problemCounts("2026-11")).toEqual({ Vanna: 1 });

    // Balasan berikutnya ke pertanyaan yang sama tidak memproses ulang.
    await handleMessage(txt("Brando", jam("10:04"), { replyToId: t.sent[0]!.id }), t.deps);
    expect(t.extractor.calls).toBe(1);
    expect(t.db.reports("2026-11")).toHaveLength(1);
  });

  it("balasan ke msgSiapa yang tidak menyebut host dikenal → ditanya lagi, lalu bisa dijawab", async () => {
    const t = setup();
    t.hasil.push(ok(tiktok(578_000)));
    const m = img("Brando Vanna", jam("10:00"));
    await handleMessage(m, t.deps);
    t.maju(2);
    await tanyaTertunda(t.deps);
    expect(t.sent.map((s) => s.text)).toEqual([msgSiapa()]);

    await handleMessage(txt("yang tadi", jam("10:01"), { replyToId: t.sent[0]!.id }), t.deps);
    expect(t.sent.map((s) => s.text)).toEqual([msgSiapa(), msgSiapa()]);

    await handleMessage(txt("brando mati", jam("10:02"), { replyToId: t.sent[1]!.id }), t.deps);
    expect(t.db.reports("2026-11")).toEqual([expect.objectContaining({ messageId: m.id, host: "Brando", isMati: true })]);
    expect(t.extractor.calls).toBe(1);
  });

  it.each([
    ["tanpa caption", ""],
    ["caption bukan nama host", "stok parfum baru masuk"],
  ])("foto %s yang BUKAN layar data live → diabaikan diam-diam (tanpa pertanyaan, antrean, catatan masalah)", async (_n, caption) => {
    const t = setup();
    t.hasil.push({ ok: false, reason: "bukan_layar_live" });
    const m = img(caption, jam("10:00"));
    await handleMessage(m, t.deps);
    expect(t.sent).toEqual([]);
    expect(t.db.pendingCaption.all()).toEqual([]);
    expect(t.db.pendingExtract.all()).toEqual([]);
    expect(t.db.problemCounts("2026-11")).toEqual({});
    expect(existsSync(t.bukti(m))).toBe(false);
    expect(t.ops()).toEqual([]);
    // Tidak ditanya ulang oleh proses ulang terjadwal.
    t.maju(10);
    await retryPending(t.deps);
    expect(t.sent).toEqual([]);
  });

  it("foto tanpa nama host yang ditolak model (mis. foto orang) → diabaikan diam-diam", async () => {
    const t = setup();
    t.hasil.push({ ok: false, reason: "ditolak" });
    await handleMessage(img("", jam("10:00")), t.deps);
    expect(t.sent).toEqual([]);
    expect(t.db.pendingCaption.all()).toEqual([]);
  });

  it("foto tanpa nama host: layar live tapi angka tidak terbaca → minta kirim ulang, tidak ditanya siapa", async () => {
    const t = setup();
    t.hasil.push({ ok: false, reason: "tidak_terbaca" });
    const m = img("", jam("10:00"));
    await handleMessage(m, t.deps);
    expect(t.sent).toEqual([expect.objectContaining({ text: msgKirimUlang("tidak_terbaca"), replyTo: m.id })]);
    expect(t.db.pendingCaption.all()).toEqual([]);
    expect(t.db.problemCounts("2026-11")).toEqual({});
  });

  it("foto tanpa nama host dan pemeriksaan gagal (layanan baca sedang gangguan) → tetap ditanya, laporan tidak hilang", async () => {
    const t = setup();
    vi.spyOn(console, "error").mockImplementation(() => {});
    t.hasil.push(new Error("529 overloaded"));
    const m = img("", jam("10:00"));
    await handleMessage(m, t.deps);
    t.maju(2);
    await tanyaTertunda(t.deps);
    expect(t.sent).toEqual([expect.objectContaining({ text: msgSiapa(), replyTo: m.id })]);

    t.hasil.push(ok(shopee(1_317_034)));
    await handleMessage(txt("Vanna", jam("10:03"), { replyToId: t.sent[0]!.id }), t.deps);
    expect(t.db.reports("2026-11")).toEqual([expect.objectContaining({ messageId: m.id, host: "Vanna" })]);
    expect(t.extractor.calls).toBe(2);
  });

  it("(c) extractor bukan_layar_live → msgKirimUlang, tidak ada laporan atau antrean", async () => {
    const t = setup();
    t.hasil.push({ ok: false, reason: "bukan_layar_live" });
    const m = img("Brando", jam("10:00"));
    await handleMessage(m, t.deps);
    expect(t.sent).toEqual([expect.objectContaining({ text: msgKirimUlang("bukan_layar_live"), replyTo: m.id })]);
    expect(t.db.reports("2026-11")).toEqual([]);
    expect(t.ops()).toEqual([]);
    expect(t.db.pendingExtract.all()).toEqual([]);
    expect(existsSync(t.bukti(m))).toBe(false);
  });

  it("(d) extractor melempar error → pendingExtract dan msgDiproses; proses ulang menyelesaikannya", async () => {
    const t = setup();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    t.hasil.push(new Error("529 overloaded"));
    const m = img("Brando", jam("10:00"));
    await expect(handleMessage(m, t.deps)).resolves.toBeUndefined();
    const path = join(t.dir, "bukti", `${m.id}.jpg`);
    expect(t.db.pendingExtract.all()).toEqual([{ msgId: m.id, imagePath: path, caption: "Brando" }]);
    expect(t.sent).toEqual([expect.objectContaining({ text: msgDiproses(), replyTo: m.id })]);
    expect(t.db.reports("2026-11")).toEqual([]);
    expect(log).toHaveBeenCalledOnce();

    // Belum 5 menit: belum diambil ulang.
    await retryPending(t.deps);
    expect(t.extractor.calls).toBe(1);

    // Masih gagal: tetap di antrean, tidak ada pesan baru.
    t.maju(6);
    t.hasil.push(new Error("529 overloaded"));
    await retryPending(t.deps);
    expect(t.extractor.calls).toBe(2);
    expect(t.db.pendingExtract.all()).toHaveLength(1);
    expect(t.sent).toHaveLength(1);

    t.hasil.push(ok(shopee(1_317_034)));
    await retryPending(t.deps);
    expect(t.db.pendingExtract.all()).toEqual([]);
    expect(t.db.reports("2026-11")).toEqual([expect.objectContaining({ messageId: m.id, host: "Brando", receivedAt: m.ts })]);
    expect(t.terakhir()).toMatchObject({ replyTo: m.id });
    expect(t.terakhir().text).toContain("Shopee +Rp1.317.034");
  });

  it("(e) ID pesan yang sama dua kali hanya diproses sekali", async () => {
    const t = setup();
    t.hasil.push(ok(shopee(1_317_034)));
    const m = img("Brando", jam("10:00"));
    await handleMessage(m, t.deps);
    await handleMessage({ ...m }, t.deps);
    expect(t.extractor.calls).toBe(1);
    expect(t.sent).toHaveLength(1);
    expect(t.db.reports("2026-11")).toHaveLength(1);
  });

  it("(i) pesan dari grup lain diabaikan", async () => {
    const t = setup();
    t.hasil.push(ok(shopee(1_317_034)));
    const lain = { chatId: "999999@g.us" };
    await handleMessage(img("Brando", jam("10:00"), lain), t.deps);
    await handleMessage(txt("#izin sakit", jam("10:01"), lain), t.deps);
    expect(t.extractor.calls).toBe(0);
    expect(t.sent).toEqual([]);
    expect(t.ops()).toEqual([]);
    expect(t.db.lastProcessedTs()).toBeNull();
  });

  it("(j) TikTok lalu Shopee dalam 1 menit, host sama → dua tanda terima, kredit tiap platform sekali", async () => {
    const t = setup();
    t.hasil.push(ok(tiktok(578_000)), ok(shopee(1_317_034)));
    await handleMessage(img("Brando", jam("10:00")), t.deps);
    await handleMessage(img("Brando", jam("10:00", 50)), t.deps);

    expect(t.sent).toHaveLength(2);
    expect(t.sent[0]?.text).toContain("TikTok +Rp578.000");
    expect(t.sent[0]?.text).not.toContain("Shopee");
    expect(t.sent[1]?.text).toContain("Shopee +Rp1.317.034");
    expect(t.sent[1]?.text).not.toContain("TikTok");

    const entries = buildLedger(t.db.reports("2026-11"), { maxGapMenit: 240, liveMulai: "09:00" });
    const total = (p: string): number => entries.filter((e) => e.platform === p).reduce((a, e) => a + (e.credit.omzet ?? 0), 0);
    expect(entries).toHaveLength(2);
    expect(total("tiktok")).toBe(578_000);
    expect(total("shopee")).toBe(1_317_034);
  });

  it("R14: ledger tanda terima memuat laporan hari sebelumnya (lintas bulan)", async () => {
    const t = setup();
    t.hasil.push(ok(shopee(1_000_000)), ok(shopee(300_000)));
    await handleMessage(img("Brando", jakartaDateTime("2026-11-30", "21:00")), t.deps);
    await handleMessage(img("Vanna", jakartaDateTime("2026-12-01", "10:00")), t.deps);
    expect(t.sent.map((s) => s.text)).toEqual([
      expect.stringContaining("Brando · Shopee +Rp1.000.000"),
      expect.stringContaining("Vanna · Shopee +Rp300.000"),
      msgMintaRiwayat(settings.hosts[0]!, "shopee"),
    ]);
  });

  it("omzet turun tanpa layar akhir → msgMintaRiwayat menag host sebelumnya; foto balasan = layar akhir 1 detik sebelum siaran baru", async () => {
    const t = setup();
    t.hasil.push(ok(shopee(1_000_000)), ok(shopee(200_000)));
    await handleMessage(img("Brando", jam("10:00")), t.deps);
    const baru = img("Vanna", jam("12:00"));
    await handleMessage(baru, t.deps);

    const brando = settings.hosts[0]!;
    expect(t.sent).toHaveLength(3);
    expect(t.sent[1]?.text).toContain("Vanna · Shopee +Rp200.000");
    expect(t.sent[2]).toMatchObject({ text: msgMintaRiwayat(brando, "shopee"), mentions: [WA.Brando] });

    t.hasil.push(ok(shopee(1_200_000, { screen: "akhir" }), tiktok(900_000)));
    const riwayat = img("", jam("12:20"), { replyToId: t.sent[2]!.id });
    await handleMessage(riwayat, t.deps);

    const akhir = t.db.reports("2026-11").filter((r) => r.messageId === riwayat.id);
    expect(akhir).toEqual([expect.objectContaining({
      host: "Brando", isMati: true, receivedAt: riwayat.ts, effectiveAt: jam("11:59", 59),
      reading: expect.objectContaining({ platform: "shopee" }),
    })]);
    expect(t.terakhir()).toMatchObject({ replyTo: riwayat.id });
    expect(t.terakhir().text).toContain("Brando · Shopee +Rp200.000");
    expect(t.terakhir().text).toContain("Layar akhir tercatat");

    const entries = buildLedger(t.db.reports("2026-11"), { maxGapMenit: 240, liveMulai: "09:00" });
    const eBaru = entries.find((e) => e.messageId === baru.id);
    expect(eBaru?.flags).toContain("siaran_baru");
    expect(eBaru?.flags).not.toContain("siaran_belum_lengkap");

    // Permintaan riwayat sudah terjawab: foto balasan berikutnya diproses sebagai laporan biasa (caption kosong).
    await handleMessage(img("", jam("12:30"), { replyToId: t.sent[2]!.id }), t.deps);
    t.maju(155); // sesudah 12:31:30
    await tanyaTertunda(t.deps);
    expect(t.terakhir().text).toBe(msgSiapa());
  });
});

describe("handleMessage: perintah", () => {
  it("(f) #izin sakit dari Brando → appendKehadiran berstatus Menunggu", async () => {
    const t = setup();
    const m = txt("#izin sakit", jam("08:15"));
    await handleMessage(m, t.deps);
    expect(t.ops()).toEqual([{
      type: "appendKehadiran",
      row: { tanggal: "2026-11-20", host: "Brando", jenis: "Sakit", alasan: "sakit", sumber: "Grup WA" },
    }]);
    expect(t.sent).toEqual([expect.objectContaining({
      text: msgAckPerintah({ kind: "izin", date: "2026-11-20", alasan: "sakit" }), replyTo: m.id,
    })]);
    expect(await flushKeSheets(t.ops())).toEqual([{
      range: "'Kehadiran'!A:A", values: [[SERIAL_20_NOV, "Brando", "Sakit", "sakit", "Grup WA", "Menunggu"]],
    }]);
  });

  it("R34: host dari nama di teks perintah (HP bersama), lalu nomor pengirim, lalu kosong", async () => {
    const t = setup();
    await handleMessage(txt("#izin 25/11 Vanna keperluan keluarga", jam("08:15"), { from: WA.asing }), t.deps);
    await handleMessage(txt("#izin cuti", jam("08:16"), { from: WA.Vanna }), t.deps);
    await handleMessage(txt("#izin telat", jam("08:17"), { from: WA.asing }), t.deps);
    expect(t.ops()).toEqual([
      { type: "appendKehadiran", row: { tanggal: "2026-11-25", host: "Vanna", jenis: "Izin", alasan: "keperluan keluarga", sumber: "Grup WA" } },
      { type: "appendKehadiran", row: { tanggal: "2026-11-20", host: "Vanna", jenis: "Cuti", alasan: "cuti", sumber: "Grup WA" } },
      { type: "appendKehadiran", row: { tanggal: "2026-11-20", host: "", jenis: "Telat", alasan: "telat", sumber: "Grup WA" } },
    ]);
    expect(t.sent[0]?.text).toBe(msgAckPerintah({ kind: "izin", date: "2026-11-25", alasan: "keperluan keluarga" }));
  });

  it("(g) #gangguan listrik lalu #normal → gangguanAktif terisi lalu kosong; baris Gangguan dengan mulai/selesai", async () => {
    const t = setup();
    await handleMessage(txt("#gangguan listrik", jam("13:00")), t.deps);
    expect(t.db.getKv("gangguanAktif")).toBeTruthy();
    expect(t.ops()).toEqual([]);
    await handleMessage(txt("#gangguan shopee Linda akun dibatasi", jam("13:10"), { from: WA.asing }), t.deps);
    await handleMessage(txt("#normal", jam("13:45")), t.deps);
    expect(t.db.getKv("gangguanAktif")).toBe("");
    expect(t.ops()).toEqual([
      { type: "appendGangguan", row: { tanggal: "2026-11-20", host: "Brando", mulai: "13:00", selesai: "13:45", alasan: "listrik", sumber: "Grup WA" } },
      { type: "appendGangguan", row: { tanggal: "2026-11-20", host: "Linda", mulai: "13:10", selesai: "13:45", alasan: "Shopee: akun dibatasi", sumber: "Grup WA" } },
    ]);
    expect(t.sent.map((s) => s.text)).toEqual([
      msgAckPerintah({ kind: "gangguan", scope: "semua", alasan: "listrik" }),
      msgAckPerintah({ kind: "gangguan", scope: "shopee", alasan: "akun dibatasi" }),
      msgAckPerintah({ kind: "normal" }),
    ]);
    expect((await flushKeSheets(t.ops()))[0]).toEqual({
      range: "'Gangguan'!A:A", values: [[SERIAL_20_NOV, "Brando", "13:00", "13:45", "listrik", "Grup WA", "Menunggu"]],
    });
  });

  it("gangguan lewat tengah malam dipecah per tanggal", async () => {
    const t = setup();
    await handleMessage(txt("#gangguan internet", jam("23:30")), t.deps);
    await handleMessage(txt("#normal", new Date(jakartaDateTime("2026-11-21", "00:20").getTime())), t.deps);
    expect(t.ops().map((o) => o.row)).toEqual([
      expect.objectContaining({ tanggal: "2026-11-20", mulai: "23:30", selesai: "23:59" }),
      expect.objectContaining({ tanggal: "2026-11-21", mulai: "00:00", selesai: "00:20" }),
    ]);
  });

  it("teks biasa dan balasan ke pesan tak dikenal diabaikan diam-diam", async () => {
    const t = setup();
    await handleMessage(txt("semangat live hari ini", jam("09:00")), t.deps);
    await handleMessage(txt("koreksi shopee 1.350.000", jam("09:01"), { replyToId: "3EB0LAIN" }), t.deps);
    expect(t.sent).toEqual([]);
    expect(t.ops()).toEqual([]);
  });
});

describe("handleMessage: koreksi", () => {
  async function adaTandaTerima() {
    const t = setup();
    t.hasil.push(ok(shopee(1_317_034), tiktok(578_000)));
    const m = img("Brando", jam("10:00"));
    await handleMessage(m, t.deps);
    const tanda = t.sent[0]!;
    const ops0 = t.ops().length;
    const opsBaru = (): OutboxOp[] => t.ops().slice(ops0);
    return { ...t, m, tanda, opsBaru };
  }

  it("(h) balasan 'koreksi shopee 1.350.000' ke tanda terima → appendKoreksi Menunggu", async () => {
    const t = await adaTandaTerima();
    const balas = txt("koreksi shopee 1.350.000", jam("10:05"), { replyToId: t.tanda.id });
    await handleMessage(balas, t.deps);
    expect(t.opsBaru()).toEqual([{
      type: "appendKoreksi",
      row: {
        tanggal: "2026-11-20", host: "Brando", masalah: 'Koreksi dari grup: "koreksi shopee 1.350.000"',
        angkaBot: 1_317_034, usulan: 1_350_000, jenis: "koreksi",
        messageId: t.m.id, platform: "shopee", field: "omzet", value: 1_350_000,
      },
    }]);
    expect(t.terakhir()).toMatchObject({ text: msgAckKoreksi("shopee"), replyTo: balas.id });
    const [baris] = await flushKeSheets(t.opsBaru());
    expect(baris?.range).toBe("'Koreksi & Atribusi'!A:A");
    expect(baris?.values[0]?.[5]).toBe("Menunggu");
  });

  it("balasan ke screenshot asli juga diterima; tanpa kata koreksi/platform diabaikan; format salah dijawab format", async () => {
    const t = await adaTandaTerima();
    // Balasan ke foto asli; WA bisa merujuk id polos ("3EB0IMGn") dari id serialisasi.
    await handleMessage(txt("tiktok pesanan 9", jam("10:06"), { replyToId: t.m.id.split("_")[2] }), t.deps);
    expect(t.opsBaru()).toEqual([expect.objectContaining({
      type: "appendKoreksi",
      row: expect.objectContaining({ messageId: t.m.id, platform: "tiktok", field: "pesanan", angkaBot: 7, usulan: 9, value: 9 }),
    })]);

    const n = t.sent.length;
    await handleMessage(txt("siap makasih", jam("10:07"), { replyToId: t.tanda.id }), t.deps);
    expect(t.sent).toHaveLength(n);

    await handleMessage(txt("harusnya 1.350.000", jam("10:08"), { replyToId: t.tanda.id }), t.deps);
    expect(t.sent).toHaveLength(n);

    await handleMessage(txt("koreksi 1.350.000", jam("10:09"), { replyToId: t.tanda.id }), t.deps);
    expect(t.terakhir().text).toBe(msgFormatKoreksi());
    await handleMessage(txt("shopee kurang", jam("10:10"), { replyToId: t.tanda.id }), t.deps);
    expect(t.sent.slice(n).map((s) => s.text)).toEqual([msgFormatKoreksi(), msgFormatKoreksi()]);
    expect(t.opsBaru()).toHaveLength(1);
  });

  it("platform yang tidak ada di laporan itu → pesan singkat tersendiri, tidak dicatat", async () => {
    const t = setup();
    t.hasil.push(ok(shopee(1_317_034)));
    const m = img("Brando", jam("10:00"));
    await handleMessage(m, t.deps);
    const n = t.ops().length;
    await handleMessage(txt("koreksi tiktok 600rb", jam("10:05"), { replyToId: t.sent[0]!.id }), t.deps);
    expect(t.terakhir().text).toBe(msgKoreksiTanpaPlatform("tiktok"));
    expect(t.terakhir().text).not.toBe(msgFormatKoreksi());
    expect(t.ops()).toHaveLength(n);
  });
});

describe("handleMessage: perintah (fix round 1)", () => {
  it("R34b: hanya token nama host persis; tanpa itu nomor pengirim, lalu kosong", async () => {
    const t = setup();
    await handleMessage(txt("#izin saya sakit", jam("08:15"), { from: WA.Brando }), t.deps);
    await handleMessage(txt("#izin gak bisa live", jam("08:16"), { from: WA.asing }), t.deps);
    await handleMessage(txt("#izin VANNA, sakit", jam("08:17"), { from: WA.Brando }), t.deps);
    expect(t.ops().map((o) => o.row)).toEqual([
      { tanggal: "2026-11-20", host: "Brando", jenis: "Sakit", alasan: "saya sakit", sumber: "Grup WA" },
      { tanggal: "2026-11-20", host: "", jenis: "Izin", alasan: "gak bisa live", sumber: "Grup WA" },
      { tanggal: "2026-11-20", host: "Vanna", jenis: "Sakit", alasan: "sakit", sumber: "Grup WA" },
    ]);
  });

  it("gambar bercaption perintah → jalur perintah, bukan msgSiapa", async () => {
    const t = setup();
    const m = img("#gangguan tiktok akun dibatasi", jam("14:00"));
    await handleMessage(m, t.deps);
    expect(JSON.parse(t.db.getKv("gangguanAktif") ?? "[]")).toEqual([
      { tanggal: "2026-11-20", mulai: "14:00", host: "Brando", alasan: "akun dibatasi", scope: "tiktok" },
    ]);
    expect(t.sent.map((s) => s.text)).toEqual([msgAckPerintah({ kind: "gangguan", scope: "tiktok", alasan: "akun dibatasi" })]);
    expect(t.extractor.calls).toBe(0);
    expect(t.db.problemCounts("2026-11")).toEqual({});
    expect(t.db.pendingCaption.take(m.id)).toBeNull();
  });
});

describe("handleMessage: tanda terima (fix round 1)", () => {
  it("omzet null → 'omzet belum terbaca', bukan +Rp0", async () => {
    const t = setup();
    t.hasil.push(ok(shopee(0, { omzet: null }), tiktok(578_000)));
    await handleMessage(img("Brando", jam("10:00")), t.deps);
    expect(t.sent[0]?.text).toContain("Shopee omzet belum terbaca");
    expect(t.sent[0]?.text).toContain("TikTok +Rp578.000*");
    expect(t.sent[0]?.text).not.toContain("+Rp0");
  });
});

describe("handleMessage: riwayat (fix round 1)", () => {
  async function adaPermintaan() {
    const t = setup();
    t.hasil.push(ok(shopee(1_000_000)), ok(shopee(200_000)));
    await handleMessage(img("Brando", jam("10:00")), t.deps);
    await handleMessage(img("Vanna", jam("12:00")), t.deps);
    const minta = t.sent[2]!;
    expect(minta.text).toBe(msgMintaRiwayat(settings.hosts[0]!, "shopee"));
    return { ...t, minta };
  }

  it("probe: balasan bercaption host lain (omzet di bawah puncak) → laporan biasa host itu; permintaan tetap terbuka", async () => {
    const t = await adaPermintaan();
    t.hasil.push(ok(shopee(450_000)));
    const probe = img("Vanna", jam("12:30"), { replyToId: t.minta.id });
    await handleMessage(probe, t.deps);
    const r = t.db.reports("2026-11").find((x) => x.messageId === probe.id);
    expect(r).toMatchObject({ host: "Vanna", isMati: false, receivedAt: probe.ts });
    expect(r && "effectiveAt" in r).toBe(false);
    expect(t.terakhir().text).toContain("Vanna · Shopee +Rp250.000");

    // Layar akhir yang sah masih bisa dikirim sesudahnya.
    t.hasil.push(ok(shopee(1_200_000, { screen: "akhir" })));
    const akhir = img("", jam("12:40"), { replyToId: t.minta.id });
    await handleMessage(akhir, t.deps);
    expect(t.db.reports("2026-11").find((x) => x.messageId === akhir.id)).toMatchObject({
      host: "Brando", isMati: true, effectiveAt: jam("11:59", 59),
    });
  });

  it("balasan tanpa nama host dengan omzet di bawah puncak siaran lama → bukan layar akhir, diproses sebagai gambar biasa", async () => {
    const t = await adaPermintaan();
    t.hasil.push(ok(shopee(450_000)));
    const probe = img("", jam("12:30"), { replyToId: t.minta.id });
    await handleMessage(probe, t.deps);
    t.maju(155);
    await tanyaTertunda(t.deps);
    expect(t.db.reports("2026-11").some((x) => x.messageId === probe.id)).toBe(false);
    expect(t.terakhir()).toMatchObject({ text: msgSiapa(), replyTo: probe.id });
    expect(t.db.pendingExtract.all()).toEqual([]);
  });

  it("siaran kemarin tanpa layar akhir: layar akhir riwayat dipasang tepat sesudah laporan terakhirnya (tidak dobel)", async () => {
    const t = setup();
    t.hasil.push(ok(shopee(1_000_000)), ok(shopee(300_000)));
    const kemarin = img("Brando", jakartaDateTime("2026-11-19", "21:00"));
    await handleMessage(kemarin, t.deps);
    await handleMessage(img("Vanna", jam("10:00")), t.deps);
    const minta = t.terakhir();
    expect(minta.text).toBe(msgMintaRiwayat(settings.hosts[0]!, "shopee"));

    t.hasil.push(ok(shopee(1_100_000, { screen: "akhir" })));
    const akhir = img("", jam("10:20"), { replyToId: minta.id });
    await handleMessage(akhir, t.deps);
    expect(t.db.reports("2026-11").find((x) => x.messageId === akhir.id)).toMatchObject({
      host: "Brando", isMati: true, effectiveAt: new Date(kemarin.ts.getTime() + 1000),
    });
    expect(t.terakhir().text).toContain("Brando · Shopee +Rp100.000");
    const entries = buildLedger(t.db.reports("2026-11"), { maxGapMenit: 240, liveMulai: "09:00" });
    expect(entries.reduce((a, e) => a + (e.credit.omzet ?? 0), 0)).toBe(1_400_000);
  });
});

describe("handleMessage: ketahanan (fix round 1)", () => {
  it("crash setelah markMessage: gambar tetap di antrean; proses ulang (≥5 menit, bukan in-flight) memulihkannya", async () => {
    const t = setup();
    t.hasil.push(new Promise<ExtractResult>(() => {})); // proses "mati" di tengah ekstraksi
    const m = img("Brando", jam("10:00"));
    void handleMessage(m, t.deps);
    await vi.waitFor(() => expect(t.extractor.calls).toBe(1));
    expect(t.db.pendingExtract.all()).toEqual([{ msgId: m.id, imagePath: t.bukti(m), caption: "Brando" }]);

    // "Restart": modul baru (set in-flight kosong) dan koneksi db baru ke berkas yang sama.
    vi.resetModules();
    const baru = await import("../src/app/handleMessage.js");
    const db2 = openDb(t.dbPath);
    dbs.push(db2);
    const deps2: HandleDeps = { ...t.deps, db: db2 };
    t.maju(2);
    await baru.handleMessage({ ...m }, deps2); // catch-up mengirim ulang pesan → diabaikan markMessage
    await baru.retryPending(deps2); // baru 2 menit → belum diambil
    expect(t.extractor.calls).toBe(1);

    t.maju(4);
    await retryPending(t.deps); // proses lama: masih in-flight → tidak diambil dobel
    expect(t.extractor.calls).toBe(1);

    t.hasil.push(ok(shopee(1_317_034)));
    await baru.retryPending(deps2);
    expect(t.extractor.calls).toBe(2);
    expect(db2.pendingExtract.all()).toEqual([]);
    expect(db2.reports("2026-11")).toEqual([expect.objectContaining({ messageId: m.id, host: "Brando", receivedAt: m.ts })]);
    expect(t.terakhir()).toMatchObject({ replyTo: m.id });
    expect(t.terakhir().text).toContain("Brando · Shopee +Rp1.317.034");
  });

  it("unduhan gagal → tetap di antrean (URL media disimpan), msgDiproses; proses ulang mengunduh lagi", async () => {
    const t = setup();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    t.gagal.unduh = true;
    const m = img("Brando", jam("10:00"));
    await handleMessage(m, t.deps);
    expect(t.db.pendingExtract.all()).toEqual([{ msgId: m.id, imagePath: "", caption: "Brando" }]);
    expect(t.sent.map((s) => s.text)).toEqual([msgDiproses()]);
    expect(t.extractor.calls).toBe(0);
    expect(log).toHaveBeenCalled();

    t.gagal.unduh = false;
    t.maju(6);
    t.hasil.push(ok(shopee(1_317_034)));
    await retryPending(t.deps);
    expect(t.db.pendingExtract.all()).toEqual([]);
    expect(existsSync(t.bukti(m))).toBe(true);
    expect(t.terakhir().text).toContain("Shopee +Rp1.317.034");
  });

  it("berkas lokal hilang → diunduh ulang saat proses ulang, tidak hilang", async () => {
    const t = setup();
    vi.spyOn(console, "error").mockImplementation(() => {});
    t.hasil.push(new Error("timeout"));
    const m = img("Brando", jam("10:00"));
    await handleMessage(m, t.deps);
    rmSync(t.bukti(m));
    t.maju(6);
    t.hasil.push(ok(shopee(1_317_034)));
    await retryPending(t.deps);
    expect(existsSync(t.bukti(m))).toBe(true);
    expect(t.db.reports("2026-11")).toHaveLength(1);
    expect(t.db.pendingExtract.all()).toEqual([]);
  });

  it("sendText melempar → handler tidak melempar, data tetap tersimpan; msgSiapa gagal → gambar tetap tertunda", async () => {
    const t = setup();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    t.gagal.kirim = true;
    t.hasil.push(ok(shopee(1_317_034)));
    const m = img("Brando", jam("10:00"));
    await expect(handleMessage(m, t.deps)).resolves.toBeUndefined();
    expect(t.db.reports("2026-11")).toHaveLength(1);
    expect(t.ops()).toEqual([{ type: "uploadBukti", messageId: m.id, path: t.bukti(m) }]);
    expect(t.db.pendingExtract.all()).toEqual([]);

    const tanpaNama = img("", jam("10:05"));
    await expect(handleMessage(tanpaNama, t.deps)).resolves.toBeUndefined();
    t.maju(7);
    await expect(tanyaTertunda(t.deps)).resolves.toBeUndefined();
    expect(log.mock.calls.some((c) => String(c[0]).includes(`${tanpaNama.id} tetap menunggu nama host`))).toBe(true);
    expect(t.db.getKv(`gambar:${tanpaNama.id}`)).not.toBeNull();
    expect(existsSync(t.bukti(tanpaNama))).toBe(true);
    expect(t.db.pendingCaption.take(tanpaNama.id)).not.toBeNull();
  });

  it("gambar tanpa URL media (unduhan WAHA gagal) → minta kirim ulang, dengan log", async () => {
    const t = setup();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const m = img("Brando", jam("10:00"), { mediaUrl: undefined });
    await expect(handleMessage(m, t.deps)).resolves.toBeUndefined();
    expect(t.sent).toEqual([expect.objectContaining({ text: msgKirimUlang("ditolak"), replyTo: m.id })]);
    expect(t.db.pendingExtract.all()).toEqual([]);
    expect(t.extractor.calls).toBe(0);
    expect(log).toHaveBeenCalledOnce();
  });

  it("proses ulang tanpa konteks gambar → item dibuang dengan log", async () => {
    const t = setup();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    t.db.pendingExtract.put("hilang", "", "");
    t.maju(6);
    await retryPending(t.deps);
    expect(t.db.pendingExtract.all()).toEqual([]);
    expect(t.extractor.calls).toBe(0);
    expect(log).toHaveBeenCalledOnce();
  });
});

describe("handleMessage: fix round 2", () => {
  it("msgSiapa gagal terkirim → proses ulang (≥5 menit) bertanya lagi; balasan nama menyelesaikannya", async () => {
    const t = setup();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    t.gagal.kirim = true;
    const m = img("", jam("10:00"));
    await handleMessage(m, t.deps);
    expect(t.sent).toEqual([]);
    expect(log).toHaveBeenCalled();

    t.gagal.kirim = false;
    await retryPending(t.deps); // belum 5 menit
    expect(t.sent).toEqual([]);
    t.maju(6);
    await retryPending(t.deps);
    expect(t.sent).toEqual([expect.objectContaining({ text: msgSiapa(), replyTo: m.id })]);
    await retryPending(t.deps); // sudah ditanya: tidak ditanya lagi
    expect(t.sent).toHaveLength(1);

    t.hasil.push(ok(shopee(1_317_034)));
    await handleMessage(txt("Vanna", jam("10:07"), { replyToId: t.sent[0]!.id }), t.deps);
    expect(t.db.reports("2026-11")).toEqual([expect.objectContaining({ messageId: m.id, host: "Vanna", receivedAt: m.ts })]);
    expect(t.db.pendingCaption.all()).toEqual([]);
    expect(t.db.problemCounts("2026-11")).toEqual({ Vanna: 1 });
  });

  it("crash saat menunggu unduhan sebelum bertanya → proses baru bertanya setelah 5 menit; proses lama tidak dobel", async () => {
    const t = setup();
    t.gagal.unduhMacet = true;
    const m = img("", jam("10:00"));
    void handleMessage(m, t.deps);
    await vi.waitFor(() => expect(t.unduhan.n).toBe(1));
    t.maju(6);
    await retryPending(t.deps); // proses lama: masih in-flight
    expect(t.unduhan.n).toBe(1);
    expect(t.sent).toEqual([]);

    vi.resetModules();
    const baru = await import("../src/app/handleMessage.js");
    const db2 = openDb(t.dbPath);
    dbs.push(db2);
    t.gagal.unduhMacet = false;
    await baru.retryPending({ ...t.deps, db: db2 });
    expect(t.sent).toEqual([expect.objectContaining({ text: msgSiapa(), replyTo: m.id })]);
    expect(existsSync(t.bukti(m))).toBe(true);
  });

  it.each(["", "Brando"])("siaran lewat tengah malam (laporan terakhir 00:30): layar akhir dipasang sesudah 00:30, caption %j", async (caption) => {
    const t = setup();
    t.hasil.push(ok(shopee(800_000)), ok(shopee(1_000_000)), ok(shopee(300_000)));
    await handleMessage(img("Brando", jakartaDateTime("2026-11-19", "23:00")), t.deps);
    const terakhirLama = img("Brando", jam("00:30"));
    await handleMessage(terakhirLama, t.deps);
    await handleMessage(img("Vanna", jam("09:00")), t.deps);
    const minta = t.terakhir();
    expect(minta.text).toBe(msgMintaRiwayat(settings.hosts[0]!, "shopee"));

    t.hasil.push(ok(shopee(1_100_000, { screen: "akhir" })));
    const akhir = img(caption, jam("09:20"), { replyToId: minta.id });
    await handleMessage(akhir, t.deps);
    expect(t.db.reports("2026-11").find((x) => x.messageId === akhir.id)).toMatchObject({
      host: "Brando", isMati: true, effectiveAt: new Date(terakhirLama.ts.getTime() + 1000),
    });
    expect(t.terakhir().text).toContain("Brando · Shopee +Rp100.000");
    const entries = buildLedger(t.db.reports("2026-11"), { maxGapMenit: 240, liveMulai: "09:00" });
    expect(entries.reduce((a, e) => a + (e.credit.omzet ?? 0), 0)).toBe(1_400_000);
  });
});

describe("handleMessage: Task 12", () => {
  it("koreksi disetujui di deps dipakai ledger tanda terima", async () => {
    const t = setup();
    t.hasil.push(ok(shopee(1_000_000)));
    const m1 = img("Brando", jam("10:00"));
    await handleMessage(m1, t.deps);
    const deps: HandleDeps = { ...t.deps, koreksi: [{ messageId: m1.id, platform: "shopee", field: "omzet", value: 1_100_000 }] };
    t.hasil.push(ok(shopee(1_300_000)));
    await handleMessage(img("Brando", jam("11:00")), deps);
    expect(t.terakhir().text).toContain("Shopee +Rp200.000");
  });

  it("gambar tertunda yang tak bisa diunduh lagi (berkas hilang) dibuang setelah 24 jam: Log Bot dan satu pesan owner", async () => {
    const t = setup();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const owner: string[] = [];
    const deps: HandleDeps = { ...t.deps, kirimOwner: async (teks: string) => { owner.push(teks); } };
    t.gagal.unduh = true;
    const m = img("Brando", jam("10:00"));
    await handleMessage(m, deps);
    t.maju(6);
    await retryPending(deps);
    t.maju(23 * 60);
    await retryPending(deps);
    expect(t.db.pendingExtract.all()).toHaveLength(1);
    expect(owner).toEqual([]);

    t.maju(60);
    await retryPending(deps);
    expect(t.db.pendingExtract.all()).toEqual([]);
    expect(t.ops().filter((o) => o.type === "appendLog")).toEqual([
      expect.objectContaining({ level: "ERROR", pesan: expect.stringContaining(m.id) }),
    ]);
    expect(owner).toEqual([msgGambarHilang("Brando", "2026-11-20", "10:00")]);
    await retryPending(deps);
    expect(owner).toHaveLength(1);
  });

  it("berkas lokal masih ada: tetap dicoba ulang walau lewat 24 jam", async () => {
    const t = setup();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const owner: string[] = [];
    const deps: HandleDeps = { ...t.deps, kirimOwner: async (teks: string) => { owner.push(teks); } };
    t.hasil.push(new Error("401 invalid x-api-key"));
    await handleMessage(img("Brando", jam("10:00")), deps);
    t.maju(25 * 60);
    t.hasil.push(new Error("401 invalid x-api-key"));
    await retryPending(deps);
    expect(t.db.pendingExtract.all()).toHaveLength(1);
    expect(owner).toEqual([]);
  });
});

describe("handleMessage: fix wave (M3, I1)", () => {
  const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);

  it("M3: ekstraktor menerima media.mimetype; tanpa itu MIME dari magic bytes; tak dikenal → minta kirim ulang", async () => {
    const t = setup();
    t.hasil.push(ok(shopee(1_000_000)), ok(shopee(1_200_000)));
    await handleMessage(img("Brando", jam("10:00"), { mime: "image/png" }), t.deps);
    t.unduhan.isi = JPEG;
    await handleMessage(img("Brando", jam("10:10"), { mime: undefined }), t.deps);
    expect(t.extractor.mimes).toEqual(["image/png", "image/jpeg"]);
    expect(t.extractor.mimes).not.toContain("application/octet-stream");

    t.unduhan.isi = Buffer.from("bukan gambar");
    const aneh = img("Brando", jam("10:20"), { mime: undefined });
    await handleMessage(aneh, t.deps);
    expect(t.extractor.calls).toBe(2);
    expect(t.terakhir()).toMatchObject({ text: msgKirimUlang("ditolak"), replyTo: aneh.id });
    expect(t.db.pendingExtract.all()).toEqual([]);
  });

  it("I1: tautan media kedaluwarsa → pesan diambil ulang menurut id untuk tautan segar, lalu diproses", async () => {
    const t = setup();
    t.gagal.tautanLama = true;
    t.hasil.push(ok(shopee(1_317_034)));
    const m = img("Brando", jam("10:00"));
    await handleMessage(m, t.deps);
    expect(t.ambilUlang).toEqual([[GROUP, m.id]]);
    expect(t.db.reports("2026-11")).toEqual([expect.objectContaining({ messageId: m.id, host: "Brando" })]);
    expect(t.terakhir().text).toContain("Shopee +Rp1.317.034");
  });

  it("I1: berkas yang sudah diunduh segera saat diterima dipakai tanpa unduh ulang", async () => {
    const t = setup();
    const m = img("Brando", jam("10:00"));
    const { simpanBukti } = await import("../src/app/bukti.js");
    simpanBukti(t.dir, m.id, JPEG, "image/jpeg");
    t.hasil.push(ok(shopee(1_317_034)));
    await handleMessage(m, t.deps);
    expect(t.unduhan.n).toBe(0);
    expect(t.db.reports("2026-11")).toHaveLength(1);
  });
});

describe("handleMessage: fix wave (I4 atribusi ulang, M5 jawaban ke gambar)", () => {
  it("I4: 'koreksi host Vanna' ke tanda terima → satu baris atribusi per platform, Atribusi terisi, Keputusan Menunggu", async () => {
    const t = setup();
    t.hasil.push(ok(shopee(1_317_034), tiktok(578_000)));
    const m = img("Brando", jam("10:00"));
    await handleMessage(m, t.deps);
    const n = t.ops().length;
    const balas = txt("koreksi host Vanna", jam("10:05"), { replyToId: t.sent[0]!.id });
    await handleMessage(balas, t.deps);
    const baru = t.ops().slice(n);
    expect(baru).toEqual([
      { type: "appendKoreksi", row: expect.objectContaining({
        tanggal: "2026-11-20", host: "Brando", jenis: "atribusi", messageId: m.id, platform: "shopee", atribusi: "Vanna", usulan: "Vanna",
      }) },
      { type: "appendKoreksi", row: expect.objectContaining({
        jenis: "atribusi", messageId: m.id, platform: "tiktok", atribusi: "Vanna",
      }) },
    ]);
    expect(t.terakhir()).toMatchObject({ text: msgAckAtribusi("Vanna"), replyTo: balas.id });
    const rows = await flushKeSheets(baru);
    expect(rows[0]?.values[0]?.slice(5, 10)).toEqual(["Menunggu", "Vanna", m.id, "shopee", "atribusi"]);
  });

  it("I4: 'bukan Brando, Vanna' ke foto asli juga diterima; nama bukan host persis → tidak dicatat", async () => {
    const t = setup();
    t.hasil.push(ok(shopee(1_317_034)));
    const m = img("Brando", jam("10:00"));
    await handleMessage(m, t.deps);
    const n = t.ops().length;
    await handleMessage(txt("bukan Brando, Vanna", jam("10:05"), { replyToId: m.id.split("_")[2] }), t.deps);
    expect(t.ops().slice(n)).toEqual([{ type: "appendKoreksi", row: expect.objectContaining({ atribusi: "Vanna", platform: "shopee" }) }]);
    await handleMessage(txt("koreksi host Vana", jam("10:06"), { replyToId: t.sent[0]!.id }), t.deps);
    expect(t.ops()).toHaveLength(n + 1);
    expect(t.terakhir().text).toBe(msgFormatKoreksi());
  });

  it("M5: balasan nama host ke gambarnya sendiri menyelesaikan gambar yang menunggu nama; koreksi sesudahnya tetap jalan", async () => {
    const t = setup();
    const m = img("", jam("10:00"));
    await handleMessage(m, t.deps);
    t.maju(2);
    await tanyaTertunda(t.deps);
    expect(t.sent.map((x) => x.text)).toEqual([msgSiapa()]);

    // Balasan tanpa nama host ke gambar: diabaikan (tidak ditanya ulang).
    await handleMessage(txt("ini yang tadi", jam("10:01"), { replyToId: m.id }), t.deps);
    expect(t.sent).toHaveLength(1);

    t.hasil.push(ok(shopee(1_317_034)));
    await handleMessage(txt("Vanna", jam("10:02"), { replyToId: m.id.split("_")[2] }), t.deps);
    expect(t.db.reports("2026-11")).toEqual([expect.objectContaining({ messageId: m.id, host: "Vanna" })]);
    expect(t.db.pendingCaption.all()).toEqual([]);

    await handleMessage(txt("koreksi shopee 1.350.000", jam("10:05"), { replyToId: m.id }), t.deps);
    expect(t.terakhir().text).toBe(msgAckKoreksi("shopee"));
    expect(t.ops().filter((o) => o.type === "appendKoreksi")).toHaveLength(1);
  });
});

describe("handleMessage: album (beberapa foto dikirim bersamaan, caption hanya di satu foto)", () => {
  const CAPTION_ALBUM = "sesi 2 linda shif pagi\nshoppe : 2.413.068\ntiktok : 513.000";

  it("caption di foto pertama: foto berikutnya dari pengirim sama (≤90 detik) ikut host itu, tanpa pertanyaan", async () => {
    const t = setup();
    t.hasil.push(ok(shopee(2_413_068)), ok(tiktok(513_000)));
    const a = img(CAPTION_ALBUM, jam("17:22"));
    const b = img("", jam("17:22", 5));
    await handleMessage(a, t.deps);
    await handleMessage(b, t.deps);
    expect(t.db.reports("2026-11").map((r) => [r.messageId, r.host, r.reading.platform])).toEqual([
      [a.id, "Linda", "shopee"], [b.id, "Linda", "tiktok"],
    ]);
    expect(t.sent.some((s) => s.text === msgSiapa())).toBe(false);
    expect(t.db.pendingCaption.all()).toEqual([]);
    expect(t.db.problemCounts("2026-11")).toEqual({});
  });

  it("caption di foto kedua: foto pertama tidak ditanya; setelah foto bercaption masuk keduanya tercatat, tanpa dibaca ulang", async () => {
    const t = setup();
    t.hasil.push(ok(tiktok(513_000)), ok(shopee(2_413_068)));
    const a = img("", jam("10:00"));
    const b = img(CAPTION_ALBUM, jam("10:00", 3));
    await handleMessage(a, t.deps);
    expect(t.sent).toEqual([]); // ditunda: menunggu foto lain di album yang sama
    await handleMessage(b, t.deps);
    expect(t.db.reports("2026-11").map((r) => [r.messageId, r.host]).sort()).toEqual([[a.id, "Linda"], [b.id, "Linda"]].sort());
    expect(t.extractor.calls).toBe(2);
    expect(t.db.pendingCaption.all()).toEqual([]);
    t.maju(10);
    await tanyaTertunda(t.deps);
    await retryPending(t.deps);
    expect(t.sent.some((s) => s.text === msgSiapa())).toBe(false);
    expect(t.db.problemCounts("2026-11")).toEqual({});
  });

  it("foto tanpa caption sendirian: ditanya setelah 90 detik (bukan langsung), sekali saja, lalu bisa dijawab", async () => {
    const t = setup();
    t.hasil.push(ok(shopee(1_317_034)));
    const m = img("", jam("10:00"));
    await handleMessage(m, t.deps);
    expect(t.sent).toEqual([]);
    t.maju(1);
    await tanyaTertunda(t.deps);
    expect(t.sent).toEqual([]);
    t.maju(1);
    await tanyaTertunda(t.deps);
    expect(t.sent).toEqual([expect.objectContaining({ text: msgSiapa(), replyTo: m.id })]);
    await tanyaTertunda(t.deps);
    expect(t.sent).toHaveLength(1);
    await handleMessage(txt("Vanna", jam("10:03"), { replyToId: t.sent[0]!.id }), t.deps);
    expect(t.db.reports("2026-11")).toEqual([expect.objectContaining({ messageId: m.id, host: "Vanna" })]);
    expect(t.db.problemCounts("2026-11")).toEqual({ Vanna: 1 });
  });

  it("pengirim lain atau lewat 90 detik: tidak digabung, tetap ditanya", async () => {
    const t = setup();
    t.hasil.push(ok(shopee(1_000_000)), ok(tiktok(500_000)), ok(tiktok(600_000)));
    await handleMessage(img("Brando", jam("10:00")), t.deps);
    const lain = img("", jam("10:00", 10), { from: WA.Vanna });
    const telat = img("", jam("10:03"));
    await handleMessage(lain, t.deps);
    await handleMessage(telat, t.deps);
    t.maju(5);
    await tanyaTertunda(t.deps);
    const tanya = t.sent.filter((s) => s.text === msgSiapa()).map((s) => s.replyTo).sort();
    expect(tanya).toEqual([lain.id, telat.id].sort());
    expect(t.db.reports("2026-11")).toHaveLength(1);
  });

  it("foto lain di album yang bukan layar live (mis. foto produk) → diabaikan diam-diam, bukan minta kirim ulang", async () => {
    const t = setup();
    t.hasil.push(ok(shopee(1_000_000)), { ok: false, reason: "bukan_layar_live" });
    await handleMessage(img("Brando", jam("10:00")), t.deps);
    const produk = img("", jam("10:00", 4));
    await handleMessage(produk, t.deps);
    expect(t.sent).toHaveLength(1); // hanya tanda terima foto Brando
    expect(t.sent[0]!.text).toContain("Brando");
    expect(t.db.pendingExtract.all()).toEqual([]);
    expect(existsSync(t.bukti(produk))).toBe(false);
  });

  it("album bercaption 'mati': foto pendamping juga layar akhir", async () => {
    const t = setup();
    t.hasil.push(ok(shopee(1_000_000)), ok(tiktok(500_000)));
    await handleMessage(img("Linda mati", jam("22:00")), t.deps);
    await handleMessage(img("", jam("22:00", 2)), t.deps);
    expect(t.db.reports("2026-11").every((r) => r.host === "Linda" && r.isMati)).toBe(true);
  });
});
