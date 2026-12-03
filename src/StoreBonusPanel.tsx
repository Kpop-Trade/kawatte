import { useEffect, useState } from "react";
import { collection, doc, onSnapshot, query, setDoc, where } from "firebase/firestore";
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

interface AdminAdjustment {
  id: string;
  date: string;
  staffName: string;
  action: "time_change" | "swap_in" | "swap_out";
  start: string;
  end: string;
}

export function StoreBonusAndToolsPanel({
  roomId,
  userId,
  userName,
  isAdmin,
  myShifts,
}: {
  roomId: string;
  userId: string;
  userName: string;
  isAdmin: boolean;
  myShifts: ShiftLite[];
}) {
  const now = new Date();
  const currentMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
  const todayStr = now.toISOString().slice(0, 10);

  const [doubleDays, setDoubleDays] = useState<string[]>([]);
  const [newDoubleDate, setNewDoubleDate] = useState("");
  const [redeemedCount, setRedeemedCount] = useState(0);
  const [redeemHistory, setRedeemHistory] = useState<string[]>([]);
  const [adjustments, setAdjustments] = useState<AdminAdjustment[]>([]);
  const [fuyoLimit, setFuyoLimit] = useState<number>(1030000);
  const [toast, setToast] = useState("");

  // 管理者専用：当日変更フォーム
  const [adjDate, setAdjDate] = useState(todayStr);
  const [adjStaff, setAdjStaff] = useState("");
  const [adjAction, setAdjAction] = useState<"time_change" | "swap_in" | "swap_out">("time_change");
  const [adjStart, setAdjStart] = useState("17:00");
  const [adjEnd, setAdjEnd] = useState("22:00");

  useEffect(() => {
    if (!roomId) return;
    const unsubConfig = onSnapshot(doc(db, "rooms", roomId, "extras", "config"), (snap) => {
      if (snap.exists()) {
        const d = snap.data();
        setDoubleDays(Array.isArray(d.doubleDays) ? d.doubleDays : []);
      }
    });
    const qAdj = query(collection(db, "rooms", roomId, "adminAdjustments"), where("date", ">=", `${currentMonth}-01`));
    const unsubAdj = onSnapshot(qAdj, (snap) => {
      const list: AdminAdjustment[] = [];
      snap.forEach((docSnap) => {
        list.push({ id: docSnap.id, ...(docSnap.data() as Omit<AdminAdjustment, "id">) });
      });
      setAdjustments(list);
    });
    return () => {
      unsubConfig();
      unsubAdj();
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

  // 管理者確定済みの当日変更を反映した出勤日セットを算出
  const myAdjustments = adjustments.filter((a) => a.staffName.trim() === userName.trim());
  const swappedOutDates = new Set(myAdjustments.filter((a) => a.action === "swap_out").map((a) => a.date));
  const swappedInDates = myAdjustments.filter((a) => a.action === "swap_in").map((a) => a.date);

  const activeWorkDates = new Set<string>();
  myShifts
    .filter((s) => s.date.startsWith(currentMonth) && !swappedOutDates.has(s.date))
    .forEach((s) => activeWorkDates.add(s.date));
  swappedInDates.forEach((d) => {
    if (d.startsWith(currentMonth)) activeWorkDates.add(d);
  });

  let earnedPoints = 0;
  activeWorkDates.forEach((dateStr) => {
    if (doubleDays.includes(dateStr)) {
      earnedPoints += 2;
    } else if (isWeekendOrHoliday(dateStr)) {
      earnedPoints += 1;
    }
  });

  // 引換後はポイント消滅・翌月持ち越しなし
  const currentPoints = redeemedCount > 0 ? 0 : earnedPoints;

  const handleRedeem = async (label: string, reqPt: number) => {
    if (currentPoints < reqPt) return;
    const nextHistory = [...redeemHistory, `${new Date().toLocaleDateString("ja-JP")}：${label}（${reqPt}pt消化）`];
    await setDoc(
      doc(db, "rooms", roomId, "extras", `user_${userId}_${currentMonth}`),
      { redeemedCount: redeemedCount + 1, redeemHistory: nextHistory },
      { merge: true }
    );
    setToast(`「${label}」と引き換えました！当月ポイントは0ptにリセットされました。`);
  };

  // 管理者専用：当日のアップ時間変更・人交代を保存
  const saveAdminAdjustment = async () => {
    if (!isAdmin || !adjStaff.trim() || !adjDate) return;
    const docId = `${adjDate}_${adjStaff.trim()}`;
    await setDoc(doc(db, "rooms", roomId, "adminAdjustments", docId), {
      date: adjDate,
      staffName: adjStaff.trim(),
      action: adjAction,
      start: adjStart,
      end: adjEnd,
      updatedAt: new Date().toISOString(),
    });
    setToast(`${adjDate}（${adjStaff.trim()}）の当日変更を管理者権限で確定しました。`);
    setAdjStaff("");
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

  const currentYear = String(now.getFullYear());
  const ytdPay = myShifts
    .filter((s) => s.date.startsWith(currentYear))
    .reduce((acc, s) => acc + (Number(s.pay) || 0), 0);
  const fuyoRatio = Math.min(100, Math.round((ytdPay / fuyoLimit) * 100));

  return (
    <div style={{ marginTop: "12px" }}>
      {toast && <div className="notice-banner">{toast}</div>}

      {/* 店舗ポイントカード（コンパクト表示） */}
      <section className="panel">
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "8px" }}>
          <div>
            <span className="eyebrow">STORE POINT（当月限定）</span>
            <h2 style={{ marginBottom: 0 }}>✨ 土日祝＆特定日ポイント</h2>
          </div>
          <div style={{ textAlign: "right" }}>
            <span style={{ fontSize: "26px", fontWeight: 900, color: "#1d4ed8" }}>{currentPoints}</span>
            <span style={{ fontSize: "13px", fontWeight: 700, color: "#475569" }}> pt</span>
          </div>
        </div>
        <p style={{ fontSize: "12.5px", marginBottom: "10px" }}>
          土日祝inで<strong>+1pt</strong> / 特定日<strong>+2pt</strong>（引換後pt消滅・翌月持ち越しなし）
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

        {redeemHistory.length > 0 && (
          <div style={{ fontSize: "12px", color: "#059669", fontWeight: 700, marginTop: "8px" }}>
            {redeemHistory.map((h, i) => (
              <div key={i}>✔ {h}</div>
            ))}
          </div>
        )}
      </section>

      {/* 管理者（店長）専用：当日アップ時間変更・交代確定＆2倍デー設定 */}
      {isAdmin && (
        <section className="panel">
          <span className="eyebrow">ADMIN ONLY（管理者専用）</span>
          <h2>👑 当日のアップ時間変更・人交代確定</h2>
          <p style={{ fontSize: "12.5px" }}>
            スタッフ側からは変更不可です。管理者がここで確定すると、対象スタッフの給与と土日祝ポイントに即反映されます。
          </p>

          <div className="field-grid">
            <div>
              <label>対象日</label>
              <input type="date" value={adjDate} onChange={(e) => setAdjDate(e.target.value)} />
            </div>
            <div>
              <label>対象スタッフ名（シフト表表記）</label>
              <input
                type="text"
                placeholder="例：佐藤"
                value={adjStaff}
                onChange={(e) => setAdjStaff(e.target.value)}
              />
            </div>
          </div>

          <div className="field-grid">
            <div>
              <label>変更区分</label>
              <select value={adjAction} onChange={(e) => setAdjAction(e.target.value as "time_change" | "swap_in" | "swap_out")}>
                <option value="time_change">⏱ アップ時間変更（早上がり・残業）</option>
                <option value="swap_in">➕ 代打で出勤追加（pt対象に追加）</option>
                <option value="swap_out">➖ 交代で休み処理（pt対象から除外）</option>
              </select>
            </div>
            <div>
              <label>確定時間（イン〜アップ）</label>
              <div style={{ display: "flex", gap: "6px" }}>
                <input type="time" value={adjStart} onChange={(e) => setAdjStart(e.target.value)} />
                <input type="time" value={adjEnd} onChange={(e) => setAdjEnd(e.target.value)} />
              </div>
            </div>
          </div>

          <button type="button" className="primary-button" onClick={() => void saveAdminAdjustment()}>
            管理者権限で確定する
          </button>

          {adjustments.length > 0 && (
            <div style={{ marginTop: "10px", fontSize: "12px", color: "#475569" }}>
              <strong>今月の確定済み当日変更：</strong>
              {adjustments.map((a) => (
                <div key={a.id}>
                  ・{a.date} {a.staffName}（
                  {a.action === "time_change"
                    ? `時間変更 ${a.start}〜${a.end}`
                    : a.action === "swap_in"
                    ? `代打出勤 ${a.start}〜${a.end}`
                    : "交代休み"}
                  ）
                </div>
              ))}
            </div>
          )}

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

      {/* 扶養メーター＆カレンダー書き出し（1パネルに集約） */}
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
