import { ActiveTransfer, DecodeResult, EncodeOptions, Frame } from "./type";
import { SerialPort } from "serialport";

// ---- CRC-16/CCITT-FALSE (poly 0x1021, init 0xFFFF)
function crc16CCITT(data: Uint8Array): number {
  let crc = 0xffff;
  for (const b of data) {
    crc ^= (b << 8) & 0xffff;
    for (let i = 0; i < 8; i++) {
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc & 0xffff;
}

export class CyphalCAN {
  private static readonly CLASSIC_CAN_MTU = 8;
  private static readonly PAYLOAD_PER_FRAME = CyphalCAN.CLASSIC_CAN_MTU - 1;
  private static readonly MAX_WRITE_DATA = 256; // лимит data в одном Write.Request (байт)

  private transferIds: Map<number, number>;
  private activeTransfers: Map<number, ActiveTransfer>; // TID -> transfer

  constructor() {
    this.transferIds = new Map();
    this.activeTransfers = new Map();
  }

  // ----- CAN ID builder (message)
  buildMessageCANID(
    priority: number,
    subjectId: number,
    sourceNodeId: number,
    anonymous = false
  ): number {
    const pri = (priority & 0b111) << 26;
    const snm = 0 << 25;
    const anon = (anonymous ? 1 : 0) << 24;
    const r23 = 0 << 23;
    const r22 = 1 << 22;
    const r21 = 1 << 21;
    const subj = (subjectId & 0x1fff) << 8;
    const r7 = 0 << 7;
    const src = sourceNodeId & 0x7f;
    return pri | snm | anon | r23 | r22 | r21 | subj | r7 | src;
  }

  // ----- CAN ID builder (service)
  buildServiceCANID(
    priority: number,
    serviceId: number,
    requestNotResponse: boolean,
    destinationNodeId: number,
    sourceNodeId: number
  ): number {
    const pri = (priority & 0b111) << 26;
    const svc = 1 << 25;
    const rnr = (requestNotResponse ? 1 : 0) << 24;
    const r23 = 0 << 23;
    const sid = (serviceId & 0x1ff) << 14;
    const dst = (destinationNodeId & 0x7f) << 7;
    const src = sourceNodeId & 0x7f;
    return pri | svc | rnr | r23 | sid | dst | src;
  }

  /**
   * Парсит CAN ID (Service) в отдельные поля
   * @param canId - CAN ID (32 бита)
   * @returns - объект с полями:
   *   raw - CAN ID (number)
   *   priority - приоритет (0..7)
   *   serviceId - ID сервиса (0..511)
   *   requestNotResponse - 1=запрос, 0=ответ
   *   sourceNode - ID узла-источника (0..127)
   *   destinationNode - ID узла-назначения (0..127)
   */
  parseServiceCanId(canId: number) {
    const serviceId = (canId >> 14) & 0x1ff; // 9 бит (бит 14..22)
    const requestNotResponse = ((canId >> 24) & 1) === 1; // 1=запрос, 0=ответ
    const destinationNode = (canId >> 7) & 0x7f; // 7 бит (бит 7..13)
    const sourceNode = canId & 0x7f; // 7 бит (бит 0..6)
    const priority = (canId >> 26) & 0x7; // 3 бита (бит 26..28)

    return {
      raw: canId >>> 0, // беззнаковое значение
      priority,
      serviceId,
      requestNotResponse,
      sourceNode,
      destinationNode,
    };
  }

  // ----- Encode/Decode

  private makeTailByte(
    start: boolean,
    end: boolean,
    toggle: boolean,
    transferId: number
  ): number {
    const b7 = (start ? 1 : 0) << 7;
    const b6 = (end ? 1 : 0) << 6;
    const b5 = (toggle ? 1 : 0) << 5;
    return b7 | b6 | b5 | (transferId & 0x1f);
  }

  private nextTransferId(canId: number): number {
    const current = this.transferIds.get(canId) ?? 0;
    const next = (current + 1) % 32;
    this.transferIds.set(canId, next);
    return current;
  }

  encode({ canId, payload, transferId }: EncodeOptions): Frame[] {
    if (typeof payload === "string") payload = Buffer.from(payload, "utf8");
    if (Buffer.isBuffer(payload)) payload = new Uint8Array(payload);

    const tid =
      transferId !== undefined ? transferId : this.nextTransferId(canId);
    const frames: Frame[] = [];

    if (payload.length <= CyphalCAN.PAYLOAD_PER_FRAME) {
      const tail = this.makeTailByte(true, true, true, tid);
      const data = new Uint8Array([...payload, tail]);
      frames.push({ can_id: canId, data });
      return frames;
    }

    // Multi-frame
    const crc = crc16CCITT(payload);
    const payloadWithCRC = new Uint8Array([
      ...payload,
      (crc >> 8) & 0xff,
      crc & 0xff,
    ]);

    let offset = 0;
    let frameIndex = 0;
    let toggle = true;

    while (offset < payloadWithCRC.length) {
      const remaining = payloadWithCRC.length - offset;
      const isLast = remaining <= CyphalCAN.PAYLOAD_PER_FRAME;
      const chunkLen = isLast ? remaining : CyphalCAN.PAYLOAD_PER_FRAME;
      const chunk = payloadWithCRC.slice(offset, offset + chunkLen);
      const tail = this.makeTailByte(frameIndex === 0, isLast, toggle, tid);
      frames.push({ can_id: canId, data: new Uint8Array([...chunk, tail]) });
      offset += chunkLen;
      frameIndex++;
      toggle = !toggle;
    }
    return frames;
  }

  decodeStreamMulti(buf: Uint8Array): DecodeResult[] {
    const results: DecodeResult[] = [];
    let offset = 0;

    while (offset < buf.length) {
      if (buf[offset] !== 0xaa) break; // старт UART
      const typeDlc = buf[offset + 1];
      const dlc = typeDlc & 0x0f;

      const canId =
        buf[offset + 2] |
        (buf[offset + 3] << 8) |
        (buf[offset + 4] << 16) |
        (buf[offset + 5] << 24);

      console.log("----------");
      console.log("canId!!", canId);

      const dataStart = offset + 6;
      const dataEnd = dataStart + dlc;
      if (dataEnd > buf.length - 1) break; // неполный кадр

      const data = buf.slice(dataStart, dataEnd); // включая tail byte
      const frame: Frame = { can_id: canId >>> 0, data: new Uint8Array(data) };

      // tail byte
      const tail = data[data.length - 1];
      const start = !!(tail & 0x80);
      const end = !!(tail & 0x40);
      const toggle = !!(tail & 0x20);
      const tid = tail & 0x1f;

      // ищем активный transfer по TID или создаём новый
      let transfer = this.activeTransfers.get(tid);

      if (!transfer) {
        transfer = { frames: [], expectedToggle: null, tid, first: true };
        this.activeTransfers.set(tid, transfer);
      }

      if (transfer.first && !start) throw new Error("SOT expected");
      if (transfer.expectedToggle === null) transfer.expectedToggle = true;
      if (toggle !== transfer.expectedToggle)
        throw new Error("toggle mismatch");
      transfer.expectedToggle = !transfer.expectedToggle;

      transfer.frames.push(frame);
      transfer.first = false;

      // если конец передачи
      if (end) {
        const payload = this.decodeFrames(transfer.frames);
        results.push({
          transferId: tid,
          multi: transfer.frames.length > 1,
          canId: frame.can_id,
          payload: payload,
        });
        this.activeTransfers.delete(tid);
      }

      offset = dataEnd + 1; // +1 стоп байт
    }

    return results;
  }

  private decodeFrames(frames: Frame[]): Uint8Array {
    if (!frames.length) throw new Error("frames required");

    const acc: Uint8Array[] = [];
    let tid: number | null = null;
    let lastSeen = false;

    for (const f of frames) {
      const data = f.data;
      if (data.length < 1) throw new Error("frame missing tail");
      const tail = data[data.length - 1];
      const end = !!(tail & 0x40);
      const transferId = tail & 0x1f;

      if (tid === null) tid = transferId;
      if (transferId !== tid) throw new Error("mixed TID");

      acc.push(data.slice(0, -1));
      lastSeen = end;
    }

    const assembled = new Uint8Array(acc.reduce((len, a) => len + a.length, 0));
    let pos = 0;
    for (const a of acc) {
      assembled.set(a, pos);
      pos += a.length;
    }

    if (frames.length === 1 && lastSeen) {
      return assembled;
    }

    if (assembled.length < 2) throw new Error("too short for CRC");
    const payload = assembled.slice(0, -2);
    const got =
      (assembled[assembled.length - 2] << 8) | assembled[assembled.length - 1];
    const exp = crc16CCITT(payload);
    if (got !== exp)
      throw new Error(
        `CRC mismatch got=0x${got.toString(16)} exp=0x${exp.toString(16)}`
      );
    return payload;
  }

  public wrapFrameForAdapter(frame: Frame): Buffer {
    const dlc = frame.data.length;
    if (dlc > 8) throw new Error(`DLC too big: ${dlc}`);

    const isExtended = frame.can_id >>> 11 !== 0; // простая проверка: >11 bits -> extended
    const typeBase = isExtended ? 0xe0 : 0xc0;
    const type = typeBase | (dlc & 0x0f); // верхняя четверть = тип, низ = DLC

    // Собираем header
    const header = Buffer.from([0xaa, type]);

    // ID LE: std -> 2 байта, ext -> 4 байта (little endian)
    let idBuf: Buffer;
    if (isExtended) {
      idBuf = Buffer.alloc(4);
      idBuf[0] = frame.can_id & 0xff;
      idBuf[1] = (frame.can_id >> 8) & 0xff;
      idBuf[2] = (frame.can_id >> 16) & 0xff;
      idBuf[3] = (frame.can_id >> 24) & 0xff;
    } else {
      idBuf = Buffer.alloc(2);
      idBuf[0] = frame.can_id & 0xff;
      idBuf[1] = (frame.can_id >> 8) & 0xff;
    }

    const dataBuf = Buffer.from(frame.data); // включает tail byte, как формирует encode()

    const footer = Buffer.from([0x55]); // стоповый байт

    return Buffer.concat([header, idBuf, dataBuf, footer]);
  }

  // сериализация DSDL-запроса uavcan.file.Write.Request.1.1
  private serializeFileWriteRequest(
    offset: number,
    path: string,
    data: Uint8Array
  ): Uint8Array {
    // 1. offset (uint40 LE, 5 байт)
    const offsetBuf = Buffer.alloc(5);
    offsetBuf.writeUIntLE(offset, 0, 5);

    // 2. path (u8 len + UTF-8 bytes)
    const pathBytes = Buffer.from(path, "utf8");
    if (pathBytes.length > 255) throw new Error("Path too long");
    const pathBuf = Buffer.concat([Buffer.from([pathBytes.length]), pathBytes]);

    // 3. data (Unstructured.1.0 → u16 len + bytes)
    if (data.length > 65535) throw new Error("Data too long (max 65535)");
    const dataBuf = Buffer.concat([
      Buffer.from([data.length & 0xff, (data.length >> 8) & 0xff]), // LE
      data,
    ]);

    return Buffer.concat([offsetBuf, pathBuf, dataBuf]);
  }

  public buildFileWriteTransfers(
    priority: number,
    sourceNodeId: number,
    destinationNodeId: number,
    path: string,
    payload: Uint8Array
  ): Frame[][] {
    const serviceId = 409; // фиксированный Service-ID
    const canFrames: Frame[][] = [];
    let offset = 0;

    // Основные чанки с данными
    while (offset < payload.length) {
      const chunk = payload.slice(offset, offset + CyphalCAN.MAX_WRITE_DATA);
      const canId = this.buildServiceCANID(
        priority,
        serviceId,
        true, // Request
        destinationNodeId,
        sourceNodeId
      );

      const reqPayload = this.serializeFileWriteRequest(offset, path, chunk);
      const frames = this.encode({ canId, payload: reqPayload });
      canFrames.push(frames);

      offset += chunk.length;
    }

    // 🔹 Финальный пустой запрос (signal EOF)
    const finalCanId = this.buildServiceCANID(
      priority,
      serviceId,
      true,
      destinationNodeId,
      sourceNodeId
    );
    const finalReqPayload = this.serializeFileWriteRequest(
      offset,
      path,
      new Uint8Array([])
    );
    const finalFrames = this.encode({
      canId: finalCanId,
      payload: finalReqPayload,
    });

    // Добавляем финальный чанк в список
    canFrames.push(finalFrames);
    return canFrames;
  }

  /**
   * Ждём response на service request
   * @param port - слушаемый порт
   * @param canId - CAN-ID исходного запроса
   * @param expectedTid - ожидаемый Transfer-ID (если null, не проверяем)
   * @param timeout - макс. время ожидания (мс)
   */
  waitServiceResponse(
    port: SerialPort,
    canId: number,
    expectedTid: number,
    timeout = 3000
  ): Promise<number> {
    return new Promise((resolve, reject) => {
      let timeoutId: NodeJS.Timeout | null = null;

      const { serviceId: expectedServiceId, destinationNode: expectedDstId } =
        this.parseServiceCanId(canId);

      const cleanup = () => {
        port.removeListener("data", onData);
        if (timeoutId) clearTimeout(timeoutId);
      };

      const onData = (chunk: Buffer) => {
        try {
          const decodedArray = this.decodeStreamMulti(chunk);

          for (const decoded of decodedArray) {
            const {
              serviceId,
              requestNotResponse,
              sourceNode: srcNode,
            } = this.parseServiceCanId(decoded.canId);

            // console.log(
            //     'resp candidate:',
            //     {canId: decoded.canId, serviceId, isResponse, srcNode, tid},
            //     Buffer.from(decoded.payload).toString('hex')
            // );

            if (
              serviceId === expectedServiceId &&
              !requestNotResponse && // ответ
              srcNode === expectedDstId && // узел назначения из запроса → источник в ответе
              (expectedTid === null || decoded.transferId === expectedTid)
            ) {
              const errorCode = decoded.payload[0] ?? 0;
              cleanup();
              resolve(errorCode);
              return;
            }
          }
        } catch (err) {
          cleanup();
          reject(err);
        }
      };

      if (!port) return reject(new Error("Порт не открыт"));
      port.addListener("data", onData);

      timeoutId = setTimeout(() => {
        cleanup();
        reject(new Error("Timeout ожидания ответа на chunk"));
      }, timeout);
    });
  }

  /**
   * Ждём ответ от узла на uavcan.file.Write.Request
   * @param port - Слушаемый порт
   * @param dstId - ID узла назначения
   * @param expectedTid - ожидаемый TID
   * @param timeout - макс. время ожидания в мс
   */
  waitFileWriteResponse(
    port: SerialPort,
    dstId: number,
    expectedTid: number | null = null,
    timeout = 3000
  ): Promise<number> {
    return new Promise((resolve, reject) => {
      let timeoutId: NodeJS.Timeout | null = null;

      const cleanup = () => {
        port.removeListener("data", onData);
        if (timeoutId) clearTimeout(timeoutId);
      };

      const onData = (chunk: Buffer) => {
        try {
          const decodedArray = this.decodeStreamMulti(chunk);

          for (const decoded of decodedArray) {
            const serviceId = (decoded.canId >> 14) & 0x1ff;
            const isResponse = ((decoded.canId >> 24) & 1) === 0; // rnr=0 → response
            const srcNode = decoded.canId & 0x7f;
            const tid = decoded.transferId;

            // console.log(
            //     'resp candidate:',
            //     {canId: decoded.canId, serviceId, isResponse, srcNode, tid},
            //     Buffer.from(decoded.payload).toString('hex')
            // );

            if (
              serviceId === 409 &&
              isResponse &&
              srcNode === dstId &&
              (expectedTid === null || expectedTid === tid)
            ) {
              const errorCode = decoded.payload[0]; // первый байт — код ошибки
              cleanup();
              resolve(errorCode);
              return;
            }
          }
        } catch (err) {
          cleanup();
          reject(err);
        }
      };

      if (!port) return reject(new Error("Порт не открыт"));
      port.addListener("data", onData);

      timeoutId = setTimeout(() => {
        cleanup();
        reject(new Error("Timeout ожидания ответа на chunk"));
      }, timeout);
    });
  }
}
