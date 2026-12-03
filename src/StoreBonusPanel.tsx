import { useEffect, useState } from "react";
import { collection, deleteDoc, doc, onSnapshot, query, setDoc, where } from "firebase/firestore";
import { db } from "./firebase";

export interface ShiftLite {
  id?: string;
  date: string;
  start?: string;
  end?: string;
  staffName?: string;
  pay?: number;
}

export function isJapaneseHoliday(dateStr: string): boolean {
  const [y, m, d] = dateStr.split("-").map(Number);
  if (!y || !m || !d) return false;
  const dt = new Date(y, m - 1, d);
  const dow = dt.getDay();
  const nthMonday = Math.floor((d - 1) / 7) + 1;

  const fixed: Record<string, boolean> = {
    "1-1": true, "2-11": true, "2-23": true, "4-29": true,
    "5-3": true, "5-4": true, "5-5": true, "8-11": true,
    "11-3": true, "11-23": true,
  };
  if (fixed[`${m}-${d}`]) return true;
  if (dow === 1 && m === 1 && nthMonday === 2) return true;
  if (dow === 1 && m === 7 && nthMonday === 3) return true;
  if (dow === 1 && m === 9 && nthMonday === 3) return true;
  if (dow === 1 && m === 10 && nthMonday === 2) return true;
  const vernal = Math.floor(20.8431 + 0.242194 * (y - 1980) - Math.floor((y - 1980) / 4));
  const autumnal = Math.floor(23.2488 + 0.242194 * (y - 1980) - Math.floor((y - 1980) / 4));
  if (m === 3 && d === vernal) return true;
  if (m === 9 && d === autumnal) return true;
  if (dow === 1) {
    const prev = new Date(y, m - 1, d - 1);
    const prevStr = `${prev.getFullYear()}-${String(prev.getMonth() + 1).padStart(2, "0")}-${String(prev.getDate()).padStart(2, "0")}`;
    if (prev.getDay() === 0 && isJapaneseHoliday(prevStr)) return true;
  }
  return false;
}

export function isWeekendOrHoliday(dateStr: string): boolean {
  const [y, m, d] = dateStr.split("-").map(Number);
  if (!y || !m || !d) return false;
  const dow = new Date(y, m - 1, d).getDay();
  return dow === 0 || dow === 6 || isJapaneseHoliday(dateStr);
}

export function downloadShiftsICS(shifts: ShiftLite[], roomName: string) {
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//KAWATTE//Shift Calendar//JP",
  ];
  shifts.forEach((s, idx) => {
    const compactDate = s.date.replace(/-/g, "");
    const startClean = (s.start || "09:00").replace(":", "") + "00";
    const endClean = (s.end || "17:00").replace(":", "") + "00";
    lines.push(
      "BEGIN:VEVENT",
      `UID:kawatte-${compactDate}-${idx}@kawatte.app`,
      `DTSTAMP:${compactDate}T000000Z`,
      `DTSTART;TZID=Asia/Tokyo:${compactDate}T${startClean}`,
      `DTEND;TZID=Asia/Tokyo:${compactDate}T${endClean}`,
      `SUMMARY:シフト (${roomName || "KAWATTE"})`,
      "END:VEVENT"
    );
  });
  lines.push("END:VCALENDAR");
  const blob = new Blob([lines.join("\r\n")], { type: "text/calendar;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "kawatte-shifts.ics";
  a.click();
  URL.revokeObjectURL(url);
}

interface PointAttendanceRecord {
  id: string;
  date: string;
  staffName: string;
  points: number;
}

export function StoreBonusAndToolsPanel({
  roomId,
  userId,
  userName,
  isAdmin,
  myShifts,
  staffCandidates = [],
}: {
  roomId: string;
  userId: string;
  userName: string;
  isAdmin: boolean;
  myShifts: ShiftLite[];
  staffCandidates?: string[];
}) {
  const now = new Date();
  const currentMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
  const todayStr = now.toISOString().slice(0, 10);

  const [doubleDays, setDoubleDays] = useState<string[]>([]);
  const [newDoubleDate, setNewDoubleDate] = useState("");
  const [redeemedCount, setRedeemedCount] = useState(0);
  const [redeemHistory, setRedeemHistory] = useState<string[]>([]);
  const [pointRecords, setPointRecords] = useState<PointAttendanceRecord[]>([]);
  const [fuyoLimit, setFuyoLimit] = useState<number>(1030000);
  const [toast, setToast] = useState("");

  // 管理者ワンタップ用：対象日（初期値は今日）＆新規スタッフ名追加
  const [targetDate, setTargetDate] = useState(todayStr);
  const [customStaffInput, setCustomStaffInput] = useState("");

  useEffect(() => {
    if (!roomId) return;
    const unsubConfig = onSnapshot(doc(db, "rooms", roomId, "extras", "config"), (snap) => {
      if (snap.exists()) {
        const d = snap.data();
        setDoubleDays(Array.isArray(d.doubleDays) ? d.doubleDays : []);
      }
    });
    const qPts = query(
      collection(db, "rooms", roomId, "pointAttendance"),
      where("date", ">=", `${currentMonth}-01`)
    );
    const unsubPts = onSnapshot(qPts, (snap) => {
      const list: PointAttendanceRecord[] = [];
      snap.forEach((docSnap) => {
        list.push({ id: docSnap.id, ...(docSnap.data() as Omit<PointAttendanceRecord, "id">) });
      });
      setPointRecords(list);
    });
    return () => {
      unsubConfig();
      unsubPts();
    };
  }, [roomId, currentMonth]);

  useEffect(() => {
    if (!roomId || !userId) return;
    const unsubUser = onSnapshot(
      doc(db, "rooms", roomId, "extras", `user_${userId}_${currentMonth}`),
      (snap) => {
        if (snap.exists()) {
          const d = snap.data();
          setRedeemedCount(Number(d.redeemedCount || 0));
          setRedeemHistory(Array.isArray(d.redeemHistory) ? d.redeemHistory : []);
          if (d.fuyoLimit) setFuyoLimit(Number(d.fuyoLimit));
        } else {
          setRedeemedCount(0);
          setRedeemHistory([]);
        }
      }
    );
    return () => unsubUser();
  }, [roomId, userId, currentMonth]);

  // 自分の今月獲得ポイント（管理者がワンタップ登録した出勤記録のみ合算）
  const myPointLogs = pointRecords.filter(
    (r) => r.date.startsWith(currentMonth) && r.staffName.trim() === userName.trim()
  );
  const earnedPoints = myPointLogs.reduce((sum, r) => {
    const pt = doubleDays.includes(r.date) ? 2 : 1;
    return sum + pt;
  }, 0);

  // 引換後はポイント消滅・翌月持ち越しなし
  const currentPoints = redeemedCount > 0 ? 0 : earnedPoints;

  const handleRedeem = async (label: string, reqPt: number) => {
    if (currentPoints < reqPt) return;
    const nextHistory = [
      ...redeemHistory,
      `${new Date().toLocaleDateString("ja-JP")}：${label}（${reqPt}pt利用・残pt消滅）`,
    ];
    await setDoc(
      doc(db, "rooms", roomId, "extras", `user_${userId}_${currentMonth}`),
      { redeemedCount: redeemedCount + 1, redeemHistory: nextHistory },
      { merge: true }
    );
    setToast(`「${label}」と引き換えました！当月ポイントは0ptにリセットされました。`);
  };

  // 管理者専用：土日祝・特定日の出勤をワンタップでON/OFF
  const isTargetBonusDay = isWeekendOrHoliday(targetDate) || doubleDays.includes(targetDate);
  const targetPointUnit = doubleDays.includes(targetDate) ? 2 : 1;

  const toggleStaffPointAttendance = async (staff: string) => {
    if (!isAdmin || !staff.trim() || !targetDate) return;
    const cleanName = staff.trim();
    const docId = `${targetDate}_${cleanName}`;
    const existing = pointRecords.find((r) => r.id === docId);
    if (existing) {
      await deleteDoc(doc(db, "rooms", roomId, "pointAttendance", docId));
      setToast(`${targetDate} の「${cleanName}」の出勤チェックを解除しました。`);
    } else {
      await setDoc(doc(db, "rooms", roomId, "pointAttendance", docId), {
        date: targetDate,
        staffName: cleanName,
        points: targetPointUnit,
      });
      setToast(`${targetDate} に「${cleanName}」の出勤（+${targetPointUnit}pt）を登録しました！`);
    }
  };

  const addDoubleDay = async () => {
    if (!isAdmin || !newDoubleDate || doubleDays.includes(newDoubleDate)) return;
    const next = [...doubleDays, newDoubleDate].sort();
    await setDoc(doc(db, "rooms", roomId, "extras", "config"), { doubleDays: next }, { merge: true });
    setNewDoubleDate("");
    setToast(`${newDoubleDate} をポイント2倍デーに登録しました。`);
  };

  const removeDoubleDay = async (target: string) => {
    if (!isAdmin) return;
    const next = doubleDays.filter((d) => d !== target);
    await setDoc(doc(db, "rooms", roomId, "extras", "config"), { doubleDays: next }, { merge: true });
  };

  // ワンタップボタン用のスタッフ候補リスト（シフト登場スタッフ＋過去チェック済みスタッフ）
  const allStaffNames = Array.from(
    new Set([
      ...staffCandidates,
      ...myShifts.map((s) => s.staffName || "").filter(Boolean),
      ...pointRecords.map((r) => r.staffName).filter(Boolean),
    ])
  ).filter(Boolean);

  const currentYear = String(now.getFullYear());
  const ytdPay = myShifts
    .filter((s) => s.date.startsWith(currentYear))
    .reduce((acc, s) => acc + (Number(s.pay) || 0), 0);
  const fuyoRatio = Math.min(100, Math.round((ytdPay / fuyoLimit) * 100));

  return (
    <div style={{ marginTop: "12px" }}>
      {toast && <div className="notice-banner">{toast}</div>}

      {/* 店舗ポイントカード（スタッフ確認＆引換用） */}
      <section className="panel">
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "8px" }}>
          <div>
            <span className="eyebrow">STORE POINT（当月限定・持ち越しなし）</span>
            <h2 style={{ marginBottom: 0 }}>✨ 土日祝＆特定日ポイント</h2>
          </div>
          <div style={{ textAlign: "right" }}>
            <span style={{ fontSize: "26px", fontWeight: 900, color: "#1d4ed8" }}>{currentPoints}</span>
            <span style={{ fontSize: "13px", fontWeight: 700, color: "#475569" }}> pt</span>
          </div>
        </div>
        <p style={{ fontSize: "12.5px", marginBottom: "10px" }}>
          土日祝の出勤（管理者確認済）で<strong>+1pt</strong> / 特定日<strong>+2pt</strong>（引換後pt消滅・翌月持ち越しなし）
        </p>

        <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
          <button
            type="button"
            className={currentPoints >= 6 ? "primary-button" : "secondary-button"}
            disabled={currentPoints < 6}
            onClick={() => void handleRedeem("ドリンクS 引換券", 6)}
          >
            🥤 6pt：ドリンクS
          </button>
          <button
            type="button"
            className={currentPoints >= 9 ? "primary-button" : "secondary-button"}
            disabled={currentPoints < 9}
            onClick={() => void handleRedeem("1セット引換券", 9)}
          >
            🎟 9pt：1セット引換券
          </button>
        </div>

        {myPointLogs.length > 0 && (
          <div style={{ fontSize: "12px", color: "#475569", marginTop: "8px" }}>
            <strong>今月の出勤確認済：</strong>
            {myPointLogs.map((l) => `${l.date.slice(5)} (+${doubleDays.includes(l.date) ? 2 : 1}pt)`).join(" / ")}
          </div>
        )}

        {redeemHistory.length > 0 && (
          <div style={{ fontSize: "12px", color: "#059669", fontWeight: 700, marginTop: "6px" }}>
            {redeemHistory.map((h, i) => (
              <div key={i}>✔ {h}</div>
            ))}
          </div>
        )}
      </section>

      {/* 管理者専用：土日祝・特定日の出勤ワンタップ登録 */}
      {isAdmin && (
        <section className="panel">
          <span className="eyebrow">ADMIN ONE-TAP CHECK（管理者専用）</span>
          <h2>👑 土日祝・特定日の出勤ワンタップ登録</h2>
          <p style={{ fontSize: "12.5px" }}>
            日付を選んでスタッフ名をタップするだけで「出勤済（+{targetPointUnit}pt）」が登録されます（もう一度タップで解除）。
          </p>

          <div className="field-grid" style={{ alignItems: "end", marginBottom: "10px" }}>
            <div>
              <label>対象日</label>
              <input
                type="date"
                value={targetDate}
                onChange={(e) => setTargetDate(e.target.value)}
                style={{ marginBottom: 0 }}
              />
            </div>
            <div style={{ fontSize: "12.5px", fontWeight: 700, paddingBottom: "10px", color: isTargetBonusDay ? "#1d4ed8" : "#64748b" }}>
              {doubleDays.includes(targetDate)
                ? "🔥 特定日（+2pt対象日）"
                : isWeekendOrHoliday(targetDate)
                ? "✨ 土日祝（+1pt対象日）"
                : "※平日のため通常は対象外（登録すると+1pt）"}
            </div>
          </div>

          {allStaffNames.length > 0 && (
            <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", marginBottom: "12px" }}>
              {allStaffNames.map((name) => {
                const checked = pointRecords.some((r) => r.id === `${targetDate}_${name}`);
                return (
                  <button
                    key={name}
                    type="button"
                    className={checked ? "primary-button" : "secondary-button"}
                    onClick={() => void toggleStaffPointAttendance(name)}
                  >
                    {checked ? `✅ ${name} (+${targetPointUnit}pt)` : `＋ ${name}`}
                  </button>
                );
              })}
            </div>
          )}

          <div style={{ display: "flex", gap: "8px" }}>
            <input
              type="text"
              placeholder="一覧にないスタッフ名を入力して出勤登録"
              value={customStaffInput}
              onChange={(e) => setCustomStaffInput(e.target.value)}
              style={{ marginBottom: 0 }}
            />
            <button
              type="button"
              className="primary-button"
              style={{ whiteSpace: "nowrap" }}
              onClick={() => {
                if (customStaffInput.trim()) {
                  void toggleStaffPointAttendance(customStaffInput.trim());
                  setCustomStaffInput("");
                }
              }}
            >
              出勤登録
            </button>
          </div>

          <div style={{ marginTop: "16px", paddingTop: "12px", borderTop: "1px solid rgba(148,163,184,0.25)" }}>
            <h3>🔥 ポイント2倍デー（特定日）設定</h3>
            <div style={{ display: "flex", gap: "8px", alignItems: "center" }}>
              <input
                type="date"
                value={newDoubleDate}
                onChange={(e) => setNewDoubleDate(e.target.value)}
                style={{ marginBottom: 0 }}
              />
              <button type="button" className="secondary-button" onClick={() => void addDoubleDay()} style={{ whiteSpace: "nowrap" }}>
                ＋ 追加
              </button>
            </div>
            {doubleDays.length > 0 && (
              <div style={{ display: "flex", gap: "6px", flexWrap: "wrap", marginTop: "8px" }}>
                {doubleDays.map((d) => (
                  <button
                    key={d}
                    type="button"
                    className="secondary-button"
                    style={{ padding: "4px 10px", fontSize: "12px" }}
                    onClick={() => void removeDoubleDay(d)}
                  >
                    {d} (×2) ✕
                  </button>
                ))}
              </div>
            )}
          </div>
        </section>
      )}

      {/* 扶養メーター＆カレンダー書き出し */}
      <section className="panel">
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "8px" }}>
          <h3 style={{ margin: 0 }}>📊 {currentYear}年 扶養ライン目安</h3>
          <select
            value={fuyoLimit}
            onChange={(e) => {
              const val = Number(e.target.value);
              setFuyoLimit(val);
              void setDoc(
                doc(db, "rooms", roomId, "extras", `user_${userId}_${currentMonth}`),
                { fuyoLimit: val },
                { merge: true }
              );
            }}
            style={{ width: "auto", marginBottom: 0, padding: "4px 8px", fontSize: "12px" }}
          >
            <option value={1030000}>103万円</option>
            <option value={1060000}>106万円</option>
            <option value={1300000}>130万円</option>
          </select>
        </div>
        <div style={{ display: "flex", justifyContent: "space-between", fontSize: "12px", fontWeight: 700, marginBottom: "4px" }}>
          <span>累計：¥{ytdPay.toLocaleString()}</span>
          <span>残り：¥{Math.max(0, fuyoLimit - ytdPay).toLocaleString()}</span>
        </div>
        <div style={{ height: "8px", borderRadius: "999px", background: "rgba(148,163,184,0.25)", overflow: "hidden", marginBottom: "12px" }}>
          <div
            style={{
              width: `${fuyoRatio}%`,
              height: "100%",
              background: fuyoRatio >= 90 ? "#dc2626" : "#2563eb",
            }}
          />
        </div>
        <button
          type="button"
          className="secondary-button"
          onClick={() => downloadShiftsICS(myShifts, "KAWATTE")}
        >
          📅 カレンダーへ一括書き出し (.ics)
        </button>
      </section>
    </div>
  );
}
