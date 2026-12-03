import { StoreBonusAndToolsPanel } from "./StoreBonusPanel";
import { useEffect, useMemo, useState, type FormEvent } from "react";
import {
  onAuthStateChanged,
  signInWithPopup,
  signOut,
  type User,
} from "firebase/auth";
import {
  arrayUnion,
  collection,
  doc,
  getDoc,
  onSnapshot,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from "firebase/firestore";
import { auth, authPersistenceReady, db, googleProvider } from "./firebase";
import { isRoomAdmin } from "./roomAccess";
import { cleanStaffId, idsAlmostMatch, matchRegisteredPerson, type RegisteredMember } from "./personMatch";
import type { ParsedShift } from "./shiftParser";

type AppTab = "calendar" | "requests" | "settings" | "admin-requests" | "admin-import" | "admin-room";

interface Profile {
  nickname: string;
  displayName: string;
  staffId: string;
  hourlyWage: number;
  nightPremium: boolean;
  transportPerShift: number;
}

interface Room {
  id: string;
  name: string;
  ownerUid: string;
  memberUids: string[];
  adminUids?: string[];
}

interface StaffMember extends RegisteredMember {
  id: string;
}

interface Shift {
  id: string;
  uid: string;
  date: string;
  start: string;
  end: string;
  staffName?: string;
  source: "import" | "cover";
  requestId?: string;
  memo?: string;
}

interface ShiftRequest {
  id: string;
  roomId: string;
  ownerUid: string;
  date: string;
  start: string;
  end: string;
  totalSlots: number;
  assignedUids: string[];
  status: "open" | "closed";
  memo: string;
  kind: "opening" | "cover";
}

const emptyProfile: Profile = {
  nickname: "",
  displayName: "",
  staffId: "",
  hourlyWage: 1200,
  nightPremium: true,
  transportPerShift: 0,
};

function describeError(reason: unknown, fallback: string) {
  const message = reason instanceof Error ? reason.message : "";
  if (/insufficient permissions|permission-denied/i.test(message)) {
    return "参加に必要な権限がありませんでした。通信を確認して、もう一度お試しください。";
  }
  return message || fallback;
}

const localDateKey = (date: Date) => new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
const today = () => localDateKey(new Date());
const formatYen = (amount: number) =>
  new Intl.NumberFormat("ja-JP", { style: "currency", currency: "JPY", maximumFractionDigits: 0 }).format(
    Math.round(amount),
  );
const isValidShiftRow = (shift: ParsedShift) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(shift.date)) return false;
  const date = new Date(`${shift.date}T00:00:00Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== shift.date) return false;
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(shift.start)
    && /^([01]\d|2[0-3]):[0-5]\d$/.test(shift.end)
    && Boolean(shift.staffName.trim());
};

function rowMatch(item: ParsedShift, members: RegisteredMember[]) {
  return matchRegisteredPerson(
    { staffId: item.staffId, staffName: item.readName ?? item.staffName },
    members,
  );
}

function shownStaffName(item: ParsedShift, members: RegisteredMember[]) {
  const decision = rowMatch(item, members);
  if (item.nameEdited || !decision.member) return item.staffName;
  return decision.officialName;
}

function monthKey(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
}

function durationAndNightMinutes(shift: Shift): { minutes: number; nightMinutes: number; breakMinutes: number; rawMinutes: number } {
  const start = new Date(`${shift.date}T${shift.start}:00`);
  const end = new Date(`${shift.date}T${shift.end}:00`);
  if (end <= start) end.setDate(end.getDate() + 1);
  const rawMinutes = Math.max(0, Math.round((end.getTime() - start.getTime()) / 60_000));
  let rawNight = 0;
  for (let minute = 0; minute < rawMinutes; minute += 1) {
    const time = new Date(start.getTime() + minute * 60_000);
    if (time.getHours() >= 22 || time.getHours() < 5) rawNight += 1;
  }
  const breakMinutes = rawMinutes > 480 ? 60 : rawMinutes > 360 ? 45 : 0;
  const minutes = Math.max(0, rawMinutes - breakMinutes);
  const dayMinutes = Math.max(0, rawMinutes - rawNight);
  const breakFromDay = Math.min(dayMinutes, breakMinutes);
  const nightMinutes = Math.max(0, rawNight - (breakMinutes - breakFromDay));
  return { minutes, nightMinutes, breakMinutes, rawMinutes };
}

function App() {
  const [user, setUser] = useState<User | null>(null);
  const [profile, setProfile] = useState<Profile>(emptyProfile);
  const [rooms, setRooms] = useState<Room[]>([]);
  const [shifts, setShifts] = useState<Shift[]>([]);
  const [requests, setRequests] = useState<ShiftRequest[]>([]);
  const [activeRoomId, setActiveRoomId] = useState("");
  const [tab, setTab] = useState<AppTab>("calendar");
  const [loading, setLoading] = useState(true);
  const [roomsLoaded, setRoomsLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [requestDate, setRequestDate] = useState(today());
  const [requestStart, setRequestStart] = useState("18:00");
  const [requestEnd, setRequestEnd] = useState("22:00");
  const [requestSlots, setRequestSlots] = useState(1);
  const [requestMemo, setRequestMemo] = useState("");
  const [month, setMonth] = useState(() => new Date());
  const [selectedDate, setSelectedDate] = useState(today());
  const [parsed, setParsed] = useState<ParsedShift[]>([]);
  const [fileName, setFileName] = useState("");
  const [selectedFiles, setSelectedFiles] = useState<File[]>([]);

  const [fileBusy, setFileBusy] = useState(false);
  const [fileProgress, setFileProgress] = useState("");
  const [staffMembers, setStaffMembers] = useState<StaffMember[]>([]);

  useEffect(() => {
    let active = true;
    let unsubscribe = () => {};
    void authPersistenceReady.then(() => {
      if (!active) return;
      unsubscribe = onAuthStateChanged(auth, async (currentUser) => {
        if (!active) return;
        setRoomsLoaded(false);
        setUser(currentUser);
        setLoading(true);
        setError("");
        if (!currentUser) {
          setLoading(false);
          return;
        }

        try {
          const profileRef = doc(db, "kawatte_users", currentUser.uid);
          const snapshot = await getDoc(profileRef);
          if (!snapshot.exists()) {
            await setDoc(profileRef, {
              ...emptyProfile,
              displayName: currentUser.displayName ?? "",
              nickname: currentUser.displayName ?? currentUser.email?.split("@")[0] ?? "ユーザー",
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
            });
          } else {
            const saved = snapshot.data();
            await setDoc(profileRef, {
              displayName: saved.displayName ?? currentUser.displayName ?? "",
              nickname: saved.nickname ?? currentUser.displayName ?? currentUser.email?.split("@")[0] ?? "ユーザー",
              hourlyWage: saved.hourlyWage ?? emptyProfile.hourlyWage,
              nightPremium: saved.nightPremium ?? emptyProfile.nightPremium,
              transportPerShift: saved.transportPerShift ?? emptyProfile.transportPerShift,
              updatedAt: serverTimestamp(),
            }, { merge: true });
          }
        } catch (reason) {
          if (active) {
            setError(describeError(reason, "ユーザープロフィールを読み込めませんでした。"));
          }
        } finally {
          if (active) setLoading(false);
        }
      }, (reason) => {
        if (active) {
          setError(`認証状態を復元できませんでした: ${reason.message}`);
          setLoading(false);
        }
      });
    }).catch((reason: unknown) => {
      if (active) {
        setError(reason instanceof Error ? reason.message : "ログイン状態を保存できませんでした。");
        setLoading(false);
      }
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    if (!user) {
      setProfile(emptyProfile);
      setRooms([]);
      setShifts([]);
      setRequests([]);
      setActiveRoomId("");
      return;
    }

    const unsubscribers = [
      onSnapshot(doc(db, "kawatte_users", user.uid), (snapshot) => {
        if (snapshot.exists()) {
          const saved = snapshot.data();
          setProfile({
            nickname: saved.nickname ?? emptyProfile.nickname,
            displayName: saved.displayName ?? emptyProfile.displayName,
            staffId: saved.staffId ?? emptyProfile.staffId,
            hourlyWage: saved.hourlyWage ?? emptyProfile.hourlyWage,
            nightPremium: saved.nightPremium ?? emptyProfile.nightPremium,
            transportPerShift: saved.transportPerShift ?? emptyProfile.transportPerShift,
          });
        }
      }, (reason) => setError(`プロフィール同期エラー: ${reason.message}`)),
      onSnapshot(
        query(collection(db, "kawatte_rooms"), where("memberUids", "array-contains", user.uid)),
        (snapshot) => {
          setRooms(snapshot.docs.map((entry) => ({ id: entry.id, ...entry.data() }) as Room));
          setRoomsLoaded(true);
        },
        (reason) => {
          setError(`ルーム同期エラー: ${reason.message}`);
          setRoomsLoaded(true);
        },
      ),
      onSnapshot(
        query(collection(db, "kawatte_shifts"), where("uid", "==", user.uid)),
        (snapshot) => setShifts(snapshot.docs.map((entry) => ({ id: entry.id, ...entry.data() }) as Shift)),
        (reason) => setError(`シフト同期エラー: ${reason.message}`),
      ),
    ];
    return () => unsubscribers.forEach((unsubscribe) => unsubscribe());
  }, [user]);

  useEffect(() => {
    if (!activeRoomId || !user) {
      setRequests([]);
      return;
    }
    return onSnapshot(
      query(collection(db, "kawatte_requests"), where("roomId", "==", activeRoomId)),
      (snapshot) => setRequests(
        snapshot.docs.map((entry) => ({ id: entry.id, ...entry.data() }) as ShiftRequest),
      ),
      (reason) => setError(`募集同期エラー: ${reason.message}`),
    );
  }, [activeRoomId, user]);

  useEffect(() => {
    if (rooms.length && !rooms.some((room) => room.id === activeRoomId)) {
      setActiveRoomId(rooms[0]!.id);
    }
  }, [rooms, activeRoomId]);

  const activeRoom = rooms.find((room) => room.id === activeRoomId);
  const canManageActiveRoom = isRoomAdmin(activeRoom, user?.uid);
  const registeredMembers = useMemo(() => {
    const list = staffMembers.filter((member) => member.staffId && member.name);
    const ownId = cleanStaffId(profile.staffId);
    if (ownId && profile.nickname.trim() && !list.some((member) => cleanStaffId(member.staffId) === ownId)) {
      list.push({ id: "profile", staffId: ownId, name: profile.nickname.trim() });
    }
    return list;
  }, [staffMembers, profile.staffId, profile.nickname]);
  const adminRooms = rooms.filter((room) => isRoomAdmin(room, user?.uid));
  const isAdminView = tab.startsWith("admin-");
  const currentMonth = monthKey(month);
  const monthlyShifts = shifts.filter((shift) => shift.date.startsWith(currentMonth));
  const monthlyPay = useMemo(() => {
    const totals = monthlyShifts.reduce(
      (result, shift) => {
        const { minutes, nightMinutes } = durationAndNightMinutes(shift);
        result.minutes += minutes;
        result.nightMinutes += nightMinutes;
        return result;
      },
      { minutes: 0, nightMinutes: 0 },
    );
    const total = (totals.minutes / 60) * profile.hourlyWage
      + (profile.nightPremium ? (totals.nightMinutes / 60) * profile.hourlyWage * 0.25 : 0)
      + monthlyShifts.length * profile.transportPerShift;
    return { ...totals, total };
  }, [monthlyShifts, profile.hourlyWage, profile.nightPremium, profile.transportPerShift]);

  useEffect(() => {
    if (isAdminView && !canManageActiveRoom) setTab("calendar");
  }, [isAdminView, canManageActiveRoom]);

  useEffect(() => {
    if (!activeRoomId || !canManageActiveRoom) {
      setStaffMembers([]);
      return;
    }
    return onSnapshot(
      query(collection(db, "kawatte_members"), where("roomId", "==", activeRoomId)),
      (snapshot) => setStaffMembers(snapshot.docs.map((entry) => {
        const data = entry.data();
        return {
          id: entry.id,
          staffId: typeof data.staffId === "string" ? data.staffId : "",
          name: typeof data.name === "string" ? data.name : "",
        };
      })),
      (reason) => setError(`メンバー同期エラー: ${reason.message}`),
    );
  }, [activeRoomId, canManageActiveRoom]);

  const runAction = async (action: () => Promise<void>, successMessage?: string) => {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await action();
      if (successMessage) setNotice(successMessage);
    } catch (reason) {
      setError(describeError(reason, "処理に失敗しました。"));
    } finally {
      setBusy(false);
    }
  };

  const openAdminView = () => {
    const room = adminRooms[0];
    if (!room) {
      setError("管理者権限のある店舗がありません。");
      return;
    }
    setActiveRoomId(room.id);
    setTab("admin-requests");
  };

  const handleLogin = () => runAction(async () => {
    googleProvider.setCustomParameters({ prompt: "select_account" });
    await signInWithPopup(auth, googleProvider);
  });





  const closeRequest = (requestItem: ShiftRequest) => {
    if (!user || !activeRoom) return;
    if (!canManageActiveRoom) {
      setError("募集を終了できるのはルーム作成者か指定された管理者のみです。");
      return;
    }
    void runAction(async () => {
      await updateDoc(doc(db, "kawatte_requests", requestItem.id), { status: "closed" });
    }, "募集を終了しました。");
  };

  const acceptRequest = (requestItem: ShiftRequest) => {
    if (!user || !activeRoom) return;
    void runAction(async () => {
      const requestRef = doc(db, "kawatte_requests", requestItem.id);
      const shiftRef = doc(collection(db, "kawatte_shifts"));
      await runTransaction(db, async (transaction) => {
        const snapshot = await transaction.get(requestRef);
        if (!snapshot.exists()) throw new Error("募集が見つかりません。");
        const data = snapshot.data();
        const assigned = data.assignedUids as string[];
        if (data.status !== "open" || assigned.length >= Number(data.totalSlots)) {
          throw new Error("この募集は終了しました。");
        }
        if (assigned.includes(user.uid)) throw new Error("この募集には参加済みです。");
        const updated = [...assigned, user.uid];
        transaction.update(requestRef, {
          assignedUids: arrayUnion(user.uid),
          status: updated.length >= Number(data.totalSlots) ? "closed" : "open",
        });
        transaction.set(shiftRef, {
          uid: user.uid,
          date: data.date,
          start: data.start,
          end: data.end,
          memo: data.memo ?? "",
          source: "cover",
          requestId: requestItem.id,
          createdAt: serverTimestamp(),
        });
      });
    }, requestItem.kind === "cover" ? "代打に応募しました。" : "シフトに応募しました。");
  };

  const saveProfile = (event: FormEvent) => {
    event.preventDefault();
    if (!user) return;
    void runAction(async () => {
      await setDoc(doc(db, "kawatte_users", user.uid), {
        nickname: profile.nickname,
        displayName: profile.displayName,
        staffId: profile.staffId.trim().toUpperCase(),
        hourlyWage: Math.max(0, Number(profile.hourlyWage) || 0),
        nightPremium: profile.nightPremium,
        transportPerShift: Math.max(0, Number(profile.transportPerShift) || 0),
        updatedAt: serverTimestamp(),
      }, { merge: true });
    }, "設定を保存しました。");
  };



  const addParsedShifts = () => {
    if (!user || !canManageActiveRoom) {
      setError("シフトの登録はルーム作成者か指定された管理者のみ行えます。");
      return;
    }
    const matches = parsed.flatMap((item) => {
      const decision = rowMatch(item, registeredMembers);
      if (!decision.ok || !decision.member) return [];
      if (!idsAlmostMatch(decision.member.staffId, profile.staffId)) return [];
      const staffName = shownStaffName(item, registeredMembers).trim();
      return [{ ...item, staffName }];
    });
    if (!matches.length) {
      setError("あなたのスタッフIDでOKになった行がありません。IDがほぼ一致し、読み取った名前が登録名と2文字以上そろっている必要があります。");
      return;
    }
    if (matches.some((item) => !isValidShiftRow(item))) {
      setError("登録対象のシフトに不正な日付・時刻・名前があります。プレビューを修正してください。");
      return;
    }

    void runAction(async () => {
      const existing = new Set(shifts.map((shift) => `${shift.date}_${shift.start}_${shift.end}`));
      const unique = matches.filter((item) => {
        const key = `${item.date}_${item.start}_${item.end}`;
        if (existing.has(key)) return false;
        existing.add(key);
        return true;
      });
      if (!unique.length) {
        setNotice("一致するシフトはすべて登録済みです。");
        return;
      }
      for (let offset = 0; offset < unique.length; offset += 450) {
        const batch = writeBatch(db);
        unique.slice(offset, offset + 450).forEach((item) => {
          const shiftRef = doc(collection(db, "kawatte_shifts"));
          batch.set(shiftRef, {
            uid: user.uid,
            date: item.date,
            start: item.start,
            end: item.end,
            staffName: item.staffName,
            source: "import",
            createdAt: serverTimestamp(),
          });
        });
        await batch.commit();
      }
      setNotice(`${unique.length} 件のシフトを登録しました。`);
      setParsed([]);
    });
  };

  const selectFiles = (files: File[]) => {
    if (!files.length) return;
    if (!canManageActiveRoom) {
      setError("シフト表の読み込みはルーム作成者か指定された管理者のみ行えます。");
      return;
    }
    setSelectedFiles(files);
    setFileName(files.map((file) => file.name).join("、"));
    setParsed([]);
    setError("");
    setNotice("");
  };


  const loadFilesWithLocalOcr = async () => {
    if (!selectedFiles.length) return;
    if (!canManageActiveRoom) {
      setError("シフト表の読み込みはルーム作成者か指定された管理者のみ行えます。");
      return;
    }
    setFileBusy(true);
    setFileProgress("ブラウザー内でOCRしています...");
    setError("");
    setNotice("");
    setParsed([]);
    try {
      const { readShiftSheetFiles } = await import("./aiShiftSheet");
      const pages = await readShiftSheetFiles(selectedFiles, (index, total, name) => {
        setFileProgress(`ローカルOCR中 (${index}/${total}): ${name}`);
      });
      const extracted = pages.flatMap((page) => page.shifts.length
        ? page.shifts.map((shift) => ({ ...shift, sourceText: page.name }))
        : page.date
          ? [{
            date: page.date,
            start: "",
            end: "",
            staffName: "",
            sourceText: page.name,
          }]
          : []);
      setParsed(extracted);
      setNotice(extracted.length
        ? `ローカル解析で${extracted.length}行を読み取りました。スタッフ名・時刻を確認、修正してから登録してください。`
        : "ローカルOCRで日付やスタッフ行を検出できませんでした。");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "ファイルを読み取れませんでした。");
    } finally {
      setFileBusy(false);
      setFileProgress("");
    }
  };

  const updateParsedShift = (index: number, field: keyof ParsedShift, value: string) => {
    setParsed((rows) => rows.map((row, rowIndex) => {
      if (rowIndex !== index) return row;
      if (field === "staffName") return { ...row, staffName: value, nameEdited: true };
      if (field === "staffId") return { ...row, staffId: value, nameEdited: false };
      return { ...row, [field]: value };
    }));
  };

  const addManualShiftRow = () => {
    setParsed((rows) => [
      ...rows,
      {
        date: today(),
        start: "09:00",
        end: "17:00",
        staffName: profile.nickname,
        readName: profile.nickname,
        sourceText: "手動入力",
      },
    ]);
  };


  const shareRoomInvite = async () => {
    if (!activeRoom) return;
    const shareUrl = window.location.origin + window.location.pathname;
    const shareText = `【KAWATTE シフト招待】\n店舗・ルーム: ${activeRoom?.name ?? ""}\nルームID (招待コード): ${activeRoom?.id ?? ""}\n\n下のリンクからログインしてルームIDを入力してください👇`;
    if (navigator.share) {
      try {
        await navigator.share({
          title: `KAWATTE - ${activeRoom?.name ?? ""} 招待`,
          text: shareText,
          url: shareUrl,
        });
        setNotice("招待リンクをシェアしました。");
        return;
      } catch (err) {
        if ((err as Error)?.name === "AbortError") return;
      }
    }
    try {
      await navigator.clipboard.writeText(`${shareText}\n${shareUrl}`);
      setNotice("招待メッセージとURLをクリップボードにコピーしました！");
    } catch {
      setError("共有に失敗しました。ルームIDを長押ししてコピーしてください。");
    }
  };

  const showSample = () => {
    const date1 = today();
    const next = new Date(`${date1}T00:00:00`);
    next.setDate(next.getDate() + 1);
    const date2 = localDateKey(next);
    setFileName("サンプル解析");
    setParsed([
      { date: date1, start: "18:00", end: "22:30", staffName: profile.nickname || "山田 花子", sourceText: `${date1} ${profile.nickname || "山田 花子"} 18:00-22:30` },
      { date: date2, start: "09:00", end: "15:00", staffName: "別のスタッフ", sourceText: `${date2} 別のスタッフ 09:00-15:00` },
    ]);
    setError("");
    setNotice("サンプルを表示しました。IDがほぼ一致し、名前が2文字以上そろった行だけ登録されます。");
  };

  if (loading || (user && !roomsLoaded)) {
    return <main className="loading-screen"><span className="spinner" />読み込み中...</main>;
  }

  if (!user) {
    return (
      <main className="login-screen">
        <section className="login-card">
          <div className="brand-mark">k</div>
                <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", marginTop: "10px" }}>
                  <button
                    className="primary-button"
                    type="button"
                    onClick={() => void shareRoomInvite()}
                  >
                    📤 SNSでシェア
                  </button>
                  <a
                    className="secondary-button"
                    href={`https://line.me/R/msg/text/?${encodeURIComponent(`【KAWATTE シフト招待】${activeRoom?.name ?? ""}\nルームID: ${activeRoom?.id ?? ""}\n${window.location.origin + window.location.pathname}`)}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    style={{ textDecoration: "none", display: "inline-flex", alignItems: "center", justifyContent: "center" }}
                  >
                    💬 LINEで送る
                  </a>
                </div>
          <p className="eyebrow">SHIFT, MADE SIMPLE</p>
          <h1>シフトを、もっと<br />自分らしく。</h1>
          <p className="muted">予定も、代打も、給与の見込みも。<br />必要な情報をひとつの場所に。</p>
          {error && <p className="alert error">{error}</p>}
          <button className="google-button" disabled={busy} onClick={handleLogin}>
            <span className="google-g">G</span>{busy ? "ログイン中..." : "Googleでログイン"}
          </button>
          <p className="footnote">ログインするとデータがクラウドに保存されます。</p>
        </section>
      </main>
    );
  }

  const calcShiftPay = (shift: Shift) => {
    const { minutes, nightMinutes, breakMinutes } = durationAndNightMinutes(shift);
    const basePay = (minutes / 60) * profile.hourlyWage;
    const nightPay = profile.nightPremium ? (nightMinutes / 60) * profile.hourlyWage * 0.25 : 0;
    const totalPay = Math.round(basePay + nightPay + profile.transportPerShift);
    return { minutes, nightMinutes, breakMinutes, basePay: Math.round(basePay), nightPay: Math.round(nightPay), totalPay };
  };

  const selectedDayShifts = shifts.filter((shift) => shift.date === selectedDate);
  const openRequestsCount = requests.filter((r) => r.status === "open").length;

  const startCoverFromShift = (shift: Shift) => {
    setRequestDate(shift.date);
    setRequestStart(shift.start);
    setRequestEnd(shift.end);
    setRequestSlots(1);
    setTab("requests");
    setNotice(`${shift.date.slice(5).replace("-", "/")} (${shift.start}〜${shift.end}) の代打募集フォームに反映しました`);
  };

  return (
    <div className="app-frame">
      <header className="topbar">
        <div className="topbar-left">
          <span className="brand-pill">KAWATTE</span>
          <select
            className="room-switcher"
            aria-label="店舗切替"
            value={activeRoomId}
            onChange={(e) => setActiveRoomId(e.target.value)}
          >
            {rooms.map((room) => (
              <option key={room.id} value={room.id}>{room.name}</option>
            ))}
          </select>
        </div>
        <div className="topbar-right">
          {adminRooms.length > 0 && (
            <button
              className={`mode-chip ${isAdminView ? "admin-active" : ""}`}
              onClick={() => (isAdminView ? setTab("calendar") : openAdminView())}
            >
              {isAdminView ? "スタッフ画面へ" : "管理者メニュー"}
            </button>
          )}
          <button className="icon-button" onClick={() => void signOut(auth)} title="ログアウト">
            ログアウト
          </button>
        </div>
      </header>

      <main className="main-content">
        {error && <div className="banner error">{error}</div>}
        {notice && <div className="banner notice">{notice}</div>}

        {tab === "calendar" && (
          <section className="view-stack">
            <div className="salary-hero-card">
              <div className="salary-hero-top">
                <div>
                  <span className="eyebrow-light">{month.getFullYear()}年{month.getMonth() + 1}月 見込み給与</span>
                  <div className="salary-amount">{formatYen(monthlyPay.total)}</div>
                </div>
                <div className="salary-pill-group">
                  <span className="stat-pill">出勤 {monthlyShifts.length}日</span>
                  <span className="stat-pill">実働 {(monthlyPay.minutes / 60).toFixed(1)}h</span>
                </div>
              </div>
              <div className="salary-breakdown">
                <div>
                  <small>基本給（休憩控除済）</small>
                  <strong>{formatYen(Math.round((monthlyPay.minutes / 60) * profile.hourlyWage))}</strong>
                </div>
                <div>
                  <small>深夜手当 (22-5時)</small>
                  <strong>{formatYen(profile.nightPremium ? Math.round((monthlyPay.nightMinutes / 60) * profile.hourlyWage * 0.25) : 0)}</strong>
                </div>
                <div>
                  <small>交通費 ({monthlyShifts.length}回)</small>
                  <strong>{formatYen(monthlyShifts.length * profile.transportPerShift)}</strong>
                </div>
              </div>
            </div>

            <div className="panel calendar-panel">
              <div className="panel-heading">
                <h2>マイシフトカレンダー</h2>
                <div className="month-controls">
                  <button aria-label="前の月" onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() - 1, 1))}>◀</button>
                  <strong>{month.getFullYear()}年 {month.getMonth() + 1}月</strong>
                  <button aria-label="次の月" onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() + 1, 1))}>▶</button>
                </div>
              </div>

              <Calendar
                month={month}
                shifts={shifts}
                selectedDate={selectedDate}
                onSelect={setSelectedDate}
                calcShiftPay={calcShiftPay}
              />
            </div>

            <div className="panel day-detail-panel">
              <div className="panel-heading">
                <h3>{selectedDate.replaceAll("-", "/")} のシフト詳細</h3>
                <button
                  className="text-button"
                  onClick={() => {
                    setRequestDate(selectedDate);
                    setTab("requests");
                  }}
                >
                  + この日の代打を募集
                </button>
              </div>

              {selectedDayShifts.length ? (
                <div className="shift-card-list">
                  {selectedDayShifts.map((shift) => {
                    const pay = calcShiftPay(shift);
                    return (
                      <article className="shift-detail-card" key={shift.id}>
                        <div className="shift-time-block">
                          <span className="shift-time-main">{shift.start} 〜 {shift.end}</span>
                          <span className="shift-meta">
                            実働 {(pay.minutes / 60).toFixed(2)}h
                            {pay.breakMinutes > 0 ? `（休憩${pay.breakMinutes}分控除）` : ""}
                            {pay.nightMinutes > 0 ? ` ・ 深夜${pay.nightMinutes}分` : ""}
                          </span>
                        </div>
                        <div className="shift-pay-block">
                          <strong className="shift-day-pay">{formatYen(pay.totalPay)}</strong>
                          <button className="cover-quick-btn" onClick={() => startCoverFromShift(shift)}>
                            代打を出す
                          </button>
                        </div>
                      </article>
                    );
                  })}
                </div>
              ) : (
                <EmptyState title="この日のシフトはありません" detail="カレンダーから別の日付をタップするか、管理者メニューからシフト表をOCR読込できます。" />
              )}
            </div>
          </section>
        )}

        {tab === "requests" && (
          <section className="view-stack">
            <div className="panel">
              <div className="panel-heading">
                <div>
                  <span className="eyebrow">COVER REQUESTS</span>
                  <h2>募集中・代打一覧 ({openRequestsCount}件)</h2>
                </div>
              </div>
              <div className="request-list">
                {requests.length ? requests.map((item) => {
                  const remaining = Math.max(0, item.totalSlots - item.assignedUids.length);
                  const alreadyJoined = item.assignedUids.includes(user.uid);
                  const isMine = item.ownerUid === user.uid;
                  return (
                    <article className={`request-card ${item.status === "open" ? "is-open" : "is-closed"}`} key={item.id}>
                      <div className="request-date-badge">
                        <strong>{item.date.slice(5).replace("-", "/")}</strong>
                        <span>{item.start}〜{item.end}</span>
                      </div>
                      <div className="request-info">
                        <div className="request-title-row">
                          <span className={`kind-tag ${item.kind}`}>{item.kind === "cover" ? "代打募集" : "追加募集"}</span>
                          <h3>{item.kind === "cover" ? "代打募集シフト" : "追加募集シフト"}</h3>
                        </div>
                        {item.memo && <p className="request-memo">{item.memo}</p>}
                        <p className="request-status-text">
                          {item.status === "open" && remaining > 0 ? `残り ${remaining} 名募集（${item.assignedUids.length}/${item.totalSlots}名確定）` : "募集終了"}
                        </p>
                      </div>
                      <div className="request-actions">
                        {item.status === "open" && !isMine && !alreadyJoined && remaining > 0 && (
                          <button
                            className="primary-button small"
                            disabled={busy}
                            onClick={() => acceptRequest(item)}
                          >
                            代わる
                          </button>
                        )}
                        {alreadyJoined && <span className="joined-badge">確定済</span>}
                        {isMine && item.status === "open" && (
                          <button
                            className="text-button"
                            disabled={busy}
                            onClick={() =>
                              closeRequest(item)
                            }
                          >
                            締切
                          </button>
                        )}
                      </div>
                    </article>
                  );
                }) : <EmptyState title="現在募集中のシフトはありません" detail="下のフォームから急な代打募集を作成できます。" />}
              </div>
            </div>

            <div className="panel">
              <div className="panel-heading">
                <div>
                  <span className="eyebrow">NEW REQUEST</span>
                  <h2>代打を募集する</h2>
                </div>
              </div>
              <form
                className="stack-form"
                onSubmit={(event) => {
                  event.preventDefault();
                  void runAction(async () => {
                    await setDoc(doc(collection(db, "kawatte_requests")), {
                      roomId: activeRoomId,
                      ownerUid: user.uid,
                      requesterUid: user.uid,
                      kind: "cover",
                      date: requestDate,
                      start: requestStart,
                      end: requestEnd,
                      totalSlots: Math.max(1, Number(requestSlots) || 1),
                      assignedUids: [],
                      memo: requestMemo.trim(),
                      status: "open",
                      createdAt: serverTimestamp(),
                    });
                    setRequestMemo("");
                  }, "代打募集を公開しました！");
                }}
              >
                <div className="form-grid-3">
                  <label className="field">
                    <span>日付</span>
                    <input type="date" value={requestDate} onChange={(e) => setRequestDate(e.target.value)} required />
                  </label>
                  <label className="field">
                    <span>開始</span>
                    <input type="time" value={requestStart} onChange={(e) => setRequestStart(e.target.value)} required />
                  </label>
                  <label className="field">
                    <span>終了</span>
                    <input type="time" value={requestEnd} onChange={(e) => setRequestEnd(e.target.value)} required />
                  </label>
                </div>
                <label className="field">
                  <span>募集人数・メモ（任意）</span>
                  <input value={requestMemo} onChange={(e) => setRequestMemo(e.target.value)} placeholder="例: 大学の試験のため代われる方お願いします！" />
                </label>
                <button className="primary-button full-width" disabled={busy}>代打募集を公開する</button>
              </form>
            </div>
          </section>
        )}

        {tab === "settings" && (
          <section className="view-stack">
            <div className="panel">
              <div className="panel-heading">
                <div>
                  <span className="eyebrow">SALARY &amp; PROFILE</span>
                  <h2>給与計算・プロフィール設定</h2>
                </div>
              </div>
              <form className="stack-form" onSubmit={saveProfile}>
                <label className="field">
                  <span>シフト表上の名前（OCR自動照合用）</span>
                  <input
                    value={profile.nickname}
                    onChange={(e) => setProfile({ ...profile, nickname: e.target.value })}
                    placeholder="例: 山田 / ヤマダ（シフト表の表記に合わせる）"
                    required
                  />
                </label>
                <div className="form-grid-2">
                  <label className="field">
                    <span>基本時給（円）</span>
                    <input
                      type="number"
                      min={0}
                      value={profile.hourlyWage}
                      onChange={(e) => setProfile({ ...profile, hourlyWage: Number(e.target.value) })}
                      required
                    />
                  </label>
                  <label className="field">
                    <span>交通費（1出勤あたり・円）</span>
                    <input
                      type="number"
                      min={0}
                      value={profile.transportPerShift}
                      onChange={(e) => setProfile({ ...profile, transportPerShift: Number(e.target.value) })}
                    />
                  </label>
                </div>
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={profile.nightPremium}
                    onChange={(e) => setProfile({ ...profile, nightPremium: e.target.checked })}
                  />
                  <span>深夜割増を自動計算する（22:00〜翌5:00は時給1.25倍）</span>
                </label>
                <p className="hint-text">※ 6時間超の勤務は45分、8時間超の勤務は60分の法定休憩が給与計算から自動控除されます。</p>
                <button className="primary-button full-width" disabled={busy}>設定を保存する</button>
              </form>
            </div>

            {activeRoom && (
              <div className="panel">
                <div className="panel-heading">
                  <h3>所属店舗情報</h3>
                </div>
                <p className="room-meta-line">店舗名: <strong>{activeRoom.name}</strong></p>
                <p className="room-meta-line">ルームID (招待コード): <code className="code-badge">{activeRoom.id}</code></p>
              </div>
            )}
          </section>
        )}

        {tab === "admin-import" && canManageActiveRoom && (
          <section className="view-stack">
            <div className="panel">
              <div className="panel-heading">
                <div>
                  <span className="eyebrow">OCR SHIFT IMPORT</span>
                  <h2>シフト表 OCR一括読込（AI不使用）</h2>
                </div>
              </div>
              <p className="hint-text">シフト表の画像（スクショ・写真）またはPDFを選択すると、端末内OCRで日付とシフト時間を自動抽出します。</p>

              <div className="upload-box">
                <input
                  type="file"
                  accept="image/*,application/pdf"
                  multiple
                  onChange={(e) => selectFiles(Array.from(e.target.files ?? []))}
                />
                {fileName && <p className="selected-file-label">選択中: {fileName}</p>}
              </div>

              <div className="button-row">
                <button
                  className="primary-button"
                  disabled={fileBusy || selectedFiles.length === 0}
                  onClick={() => void loadFilesWithLocalOcr()}
                >
                  {fileBusy ? "OCR解析中..." : "OCRでシフトを読み取る"}
                </button>
                <button className="secondary-button" type="button" onClick={addManualShiftRow}>
                  + 行を手動追加
                </button>
                <button className="secondary-button" type="button" onClick={showSample}>
                  サンプル読込
                </button>
              </div>

              {fileProgress && <p className="progress-pill">{fileProgress}</p>}

              {parsed.length > 0 && (
                <div className="parsed-editor">
                  <div className="panel-heading">
                    <h3>抽出結果の確認・修正 ({parsed.length}件)</h3>
                    <button className="primary-button small" disabled={busy} onClick={addParsedShifts}>
                      自分のシフトとして登録
                    </button>
                  </div>
                  <div className="parsed-list">
                    {parsed.map((row, idx) => (
                      <div className="parsed-row" key={idx}>
                        <input
                          type="text"
                          value={row.staffName}
                          onChange={(e) => updateParsedShift(idx, "staffName", e.target.value)}
                          placeholder="スタッフ名"
                        />
                        <input
                          type="date"
                          value={row.date}
                          onChange={(e) => updateParsedShift(idx, "date", e.target.value)}
                        />
                        <input
                          type="time"
                          value={row.start}
                          onChange={(e) => updateParsedShift(idx, "start", e.target.value)}
                        />
                        <input
                          type="time"
                          value={row.end}
                          onChange={(e) => updateParsedShift(idx, "end", e.target.value)}
                        />
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </section>
        )}

        {tab === "admin-requests" && canManageActiveRoom && (
          <section className="view-stack">
            <div className="panel">
              <div className="panel-heading">
                <div>
                  <span className="eyebrow">ADMIN REQUESTS</span>
                  <h2>店舗の代打・募集管理</h2>
                </div>
              </div>
              <div className="request-list">
                {requests.length ? requests.map((item) => {
                  const remaining = Math.max(0, item.totalSlots - item.assignedUids.length);
                  return (
                    <article className="request-card" key={item.id}>
                      <div className="request-date-badge">
                        <strong>{item.date.slice(5).replace("-", "/")}</strong>
                        <span>{item.start}〜{item.end}</span>
                      </div>
                      <div className="request-info">
                        <h3>{item.kind === "cover" ? "代打募集" : "追加募集"}</h3>
                        <p className="request-status-text">
                          {item.status === "open" && remaining ? `あと ${remaining} 名募集` : "募集終了"} ・ 確定 {item.assignedUids.length}/{item.totalSlots}名
                        </p>
                      </div>
                      {item.status === "open" && (
                        <button
                          className="text-button"
                          disabled={busy}
                          onClick={() => closeRequest(item)}
                        >
                          終了
                        </button>
                      )}
                    </article>
                  );
                }) : <EmptyState title="募集データはありません" detail="スタッフから代打募集が出されるとここに表示されます。" />}
              </div>
            </div>
          </section>
        )}

        {tab === "admin-room" && canManageActiveRoom && activeRoom && (
          <section className="view-stack">
            <div className="panel">
              <div className="panel-heading">
                <div>
                  <span className="eyebrow">ROOM SETTINGS</span>
                  <h2>店舗ルーム管理</h2>
                </div>
              </div>
              <p className="room-meta-line">店舗名: <strong>{activeRoom.name}</strong></p>
              <p className="room-meta-line">ルームID (招待コード): <code className="code-badge">{activeRoom.id}</code></p>
              <p className="room-meta-line">参加メンバー数: <strong>{activeRoom.memberUids.length}名</strong></p>
            </div>
          </section>
        )}
      </main>

      {activeRoom && user && (
          <StoreBonusAndToolsPanel
            roomId={activeRoom.id}
            userId={user.uid}
            userName={user.displayName || "スタッフ"}
            isAdmin={Boolean(isRoomAdmin(activeRoom, user.uid) && (tab === "admin-requests" || tab === "admin-import" || tab === "admin-room"))}
            myShifts={Array.isArray(shifts) ? shifts : []} allRoomShifts={Array.isArray(shifts) ? shifts : []}
          />
        )}
        <nav className="bottom-nav" aria-label="メインナビゲーション">
            <div className="nav-glass-pill" aria-hidden="true" />
        {!isAdminView ? (
          <>
            <button className={tab === "calendar" ? "nav-item active" : "nav-item"} onClick={() => setTab("calendar")}>
              <span className="nav-icon">📅</span>
              <span>カレンダー</span>
            </button>
            <button className={tab === "requests" ? "nav-item active" : "nav-item"} onClick={() => setTab("requests")}>
              <span className="nav-icon">🤝</span>
              <span>代打募集{openRequestsCount > 0 ? `(${openRequestsCount})` : ""}</span>
            </button>
            <button className={tab === "settings" ? "nav-item active" : "nav-item"} onClick={() => setTab("settings")}>
              <span className="nav-icon">💴</span>
              <span>給与・設定</span>
            </button>
          </>
        ) : (
          <>
            <button className={tab === "admin-import" ? "nav-item active" : "nav-item"} onClick={() => setTab("admin-import")}>
              <span className="nav-icon">📷</span>
              <span>OCR読込</span>
            </button>
            <button className={tab === "admin-requests" ? "nav-item active" : "nav-item"} onClick={() => setTab("admin-requests")}>
              <span className="nav-icon">📋</span>
              <span>募集管理</span>
            </button>
            <button className={tab === "admin-room" ? "nav-item active" : "nav-item"} onClick={() => setTab("admin-room")}>
              <span className="nav-icon">🏪</span>
              <span>店舗設定</span>
            </button>
          </>
        )}
      </nav>
    </div>
  );
}

function Calendar({
  month,
  shifts,
  selectedDate,
  onSelect,
  calcShiftPay,
}: {
  month: Date;
  shifts: Shift[];
  selectedDate: string;
  onSelect: (date: string) => void;
  calcShiftPay: (shift: Shift) => { totalPay: number };
}) {
  const firstDay = new Date(month.getFullYear(), month.getMonth(), 1).getDay();
  const startOffset = (firstDay + 6) % 7;
  const days = new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate();
  const cells = [...Array(startOffset).fill(null), ...Array.from({ length: days }, (_, index) => index + 1)];
  while (cells.length % 7) cells.push(null);

  const shiftsByDate = shifts.reduce<Record<string, Shift[]>>((acc, shift) => {
    (acc[shift.date] ??= []).push(shift);
    return acc;
  }, {});

  return (
    <div className="calendar">
      <div className="weekdays">
        {["月", "火", "水", "木", "金", "土", "日"].map((day) => (
          <span key={day}>{day}</span>
        ))}
      </div>
      <div className="calendar-days">
        {cells.map((day, index) => {
          if (!day) return <span className="calendar-empty" key={`empty-${index}`} />;
          const date = `${monthKey(month)}-${String(day).padStart(2, "0")}`;
          const dayShifts = shiftsByDate[date] ?? [];
          const dayPay = dayShifts.reduce((sum, s) => sum + calcShiftPay(s).totalPay, 0);
          return (
            <button
              key={date}
              className={`calendar-day${date === selectedDate ? " selected" : ""}${dayShifts.length ? " has-shift" : ""}`}
              onClick={() => onSelect(date)}
            >
              <span className="day-num">{day}</span>
              {dayShifts.length > 0 && (
                <div className="day-shift-pills">
                  <span className="day-time-badge">{dayShifts[0].start.slice(0, 5)}-{dayShifts[0].end.slice(0, 5)}</span>
                  <span className="day-pay-badge">¥{dayPay.toLocaleString()}</span>
                </div>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function EmptyState({ title, detail }: { title: string; detail: string }) {
  return (
    <div className="empty-state">
      <strong>{title}</strong>
      <p>{detail}</p>
    </div>
  );
}

export default App;
