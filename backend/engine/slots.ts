type Release = () => void;
type Ticket = {
  run: string; limit: number; keys: string[]; priority: number;
  admit: () => boolean; finish: (release?: Release) => void;
};

export class Slots {
  private waiting: Ticket[] = [];
  private active = new Set<Ticket>();
  private readonly held: (key: string) => boolean;

  constructor(held: (key: string) => boolean) { this.held = held; }

  take(ticket: Omit<Ticket, 'finish'>) {
    return new Promise<Release | undefined>((finish) => {
      this.waiting.push({ ...ticket, finish });
      this.pulse();
    });
  }

  pulse() {
    this.waiting.sort((a, b) => b.priority - a.priority);
    for (const request of [...this.waiting]) {
      if (!request.admit()) {
        this.remove(request);
        request.finish();
        continue;
      }
      const active = [...this.active];
      if (active.length >= 4 || active.filter((item) => item.run === request.run).length >= request.limit ||
        request.keys.some((key) => this.held(key) || active.some((item) => item.keys.includes(key)))) continue;
      this.remove(request);
      this.active.add(request);
      request.finish(() => {
        this.active.delete(request);
        this.pulse();
      });
    }
  }

  private remove(request: Ticket) { this.waiting.splice(this.waiting.indexOf(request), 1); }
}
