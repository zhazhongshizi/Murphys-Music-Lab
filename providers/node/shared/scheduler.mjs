// One running operation. Playback can pass waiting reads within its current
// session, never a write, verification or authentication transition.
export class RequestScheduler {
  pending = [];
  running = false;
  timer = null;
  snapshot = null;

  enqueue(method, readOnly, run) {
    return new Promise((resolve, reject) => {
      const barrier = !readOnly || method.startsWith('auth.') || method === 'library.verify';
      const playback = method === 'playback.resolve';
      let i = this.pending.length;
      if (playback) {
        while (i && !this.pending[i-1].barrier && !this.pending[i-1].playback) i--;
      }
      this.pending.splice(i, 0, { barrier, playback, run, resolve, reject });
      if (!this.running) {
        this.running = true;
        queueMicrotask(() => this.drain());
      }
    });
  }

  async drain() {
    while (this.pending.length) {
      const job = this.pending.shift();
      try { job.resolve(await job.run()); }
      catch (error) { job.reject(error); }
    }
    this.running = false;
  }

  // Expired large page arrays must not stay reachable until the next request.
  set page(value) {
    clearTimeout(this.timer);
    this.snapshot = value;
    this.timer = value && setTimeout(() => { this.snapshot = null; this.timer = null; }, 15000);
    this.timer?.unref();
  }

  get page() { return this.snapshot; }
}
