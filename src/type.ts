export interface Frame {
  can_id: number;
  data: Uint8Array;
}

export interface EncodeOptions {
  canId: number;
  payload: Uint8Array | Buffer | string;
  transferId?: number;
}
export interface DecodeResult {
  canId: number; // CAN ID одинаковый для всех фреймов в transfer
  payload: Uint8Array; // уже собранный payload (с проверкой CRC, если multi)
  transferId: number; // TID из tail byte
  multi: boolean; // multi-frame или single-frame
}
export interface ActiveTransfer {
  frames: Frame[];
  expectedToggle: boolean | null;
  tid: number;
  first: boolean;
}
