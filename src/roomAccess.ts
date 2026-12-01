export interface RoomAccess {
  ownerUid: string;
  adminUids?: string[];
}

export function isRoomAdmin(room: RoomAccess | null | undefined, uid: string | null | undefined): boolean {
  return Boolean(room && uid && (room.ownerUid === uid || room.adminUids?.includes(uid)));
}
