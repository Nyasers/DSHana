// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Nyasers
//
// packages/host/src/byte-queue.ts — 到达字节的队列缓冲（中继的两个方向共用）
//
// 为什么不是「收一块拼一次」：Buffer.concat 每次都要把已攒的全部重拷一遍，一条 n 字节的消息
// 按 m 块到达就是 O(n·m) 次拷贝。实测 22 MB 消息按 16 KB 块到达，累积拼接要 3962 ms，
// 队列版 8 ms。块越小越慢是累积拼接的特征，队列没有这个形态。
//
// 取用纪律：单块之内一律返回视图，不拷字节；只有跨块取用才拼一次，且只拼被取走的那一段。
// 底层 Buffer 由 GC 管，视图不延长任何人的持有期（收下的块在被取完前一直挂在队列里）。

/** 到达字节的先进先出缓冲。 */
export class ByteQueue {
  #chunks: Buffer[] = [];
  /** 首块已消费的偏移：每取一小段就 shift 整个数组太贵，先在这个偏移上走。 */
  #offset = 0;
  #length = 0;

  /** 队列里还没被取走的字节数。 */
  get length(): number {
    return this.#length;
  }

  /** 收下一块。空块直接丢（不占队列位）。 */
  push(chunk: Buffer): void {
    if (chunk.length === 0) return;
    this.#chunks.push(chunk);
    this.#length += chunk.length;
  }

  /**
   * 看前 n 字节而不取走。
   *
   * 只用于帧头这种十几字节的探针：跨块时会拼一小段临时 buffer（帧头最多 14 字节）。
   * 不足 n 字节返回 null，调用方据此继续攒。
   */
  peek(n: number): Buffer | null {
    if (n <= 0) return Buffer.alloc(0);
    if (this.#length < n) return null;
    const first = this.#chunks[0];
    const head = this.#offset === 0 ? first : first.subarray(this.#offset);
    if (head.length >= n) return head.subarray(0, n);
    const out = Buffer.allocUnsafe(n);
    let at = 0;
    for (let i = 0; i < this.#chunks.length && at < n; i += 1) {
      const c = i === 0 ? head : this.#chunks[i];
      const take = Math.min(n - at, c.length);
      c.copy(out, at, 0, take);
      at += take;
    }
    return out;
  }

  /**
   * 取走 n 字节。单块之内返回视图（零拷贝），跨块时整段拼一次。
   *
   * 返回的视图指向队列里挂着的同一份内存：取用方在写出去之前不要改它。
   */
  take(n: number): Buffer {
    if (n <= 0) return Buffer.alloc(0);
    if (n > this.#length) throw new RangeError(`byte-queue: 取走 ${n} 字节，队列里只有 ${this.#length} 字节`);
    this.#length -= n;
    const first = this.#chunks[0];
    const available = first.length - this.#offset;
    if (available > n) {
      const out = first.subarray(this.#offset, this.#offset + n);
      this.#offset += n;
      return out;
    }
    if (available === n) {
      const out = this.#offset === 0 ? first : first.subarray(this.#offset);
      this.#chunks.shift();
      this.#offset = 0;
      return out;
    }
    const out = Buffer.allocUnsafe(n);
    let at = 0;
    while (at < n) {
      const c = this.#chunks[0];
      const start = this.#offset;
      const avail = c.length - start;
      const want = n - at;
      if (avail <= want) {
        c.copy(out, at, start);
        at += avail;
        this.#chunks.shift();
        this.#offset = 0;
      } else {
        c.copy(out, at, start, start + want);
        this.#offset = start + want;
        at = n;
      }
    }
    return out;
  }

  /** 丢掉全部积压（连接收尾时用）。 */
  clear(): void {
    this.#chunks = [];
    this.#offset = 0;
    this.#length = 0;
  }
}
