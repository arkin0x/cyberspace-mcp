// allowance.ts: how much one stage of a picture may cost, so that no object
// can hold the drawing up, whoever wrote it. Work is counted in pixels' worth
// where it is done, inside the loops, and the clock is looked at now and then
// for a machine slower than the counting expects. What does not fit is left
// out and the picture says so.
/** Work between two looks at the clock: some 10 to 50 ms of it. */
const SLICE = 4_000_000;
export class Allowance {
    total;
    deadline;
    /** Pixels' worth of work done. Whoever does work adds to it. */
    spent = 0;
    stop;
    pause = 0;
    late = false;
    /** `total` work at most, and none past `deadline` (performance.now()). */
    constructor(total, deadline) {
        this.total = total;
        this.deadline = deadline;
        this.stop = total;
    }
    /** Lets the next object do this much and no more. */
    share(work) {
        this.stop = Math.min(this.total, this.spent + work);
        this.pause = this.spent;
    }
    /** Whether there is work left to do it with. Asked before every face, edge and dot. */
    more() {
        if (this.spent < this.pause)
            return true;
        if (performance.now() > this.deadline)
            this.late = true;
        if (this.late || this.spent >= this.stop)
            return false;
        this.pause = Math.min(this.stop, this.spent + SLICE);
        return true;
    }
    /** Nothing is left for anyone. */
    get over() {
        return this.late || this.spent >= this.total;
    }
}
/**
 * Does `each` for everything in `list`, in order. One thing (`thingOf`) gets
 * at most `share` of the whole until all the others have had their turn; then
 * the ones cut short go on with what is left. So a heavy object is drawn last
 * and in part, and never in place of the rest. `each` starts at `from`, stops
 * when the allowance says so, and answers where it stopped, or -1 when done.
 * Answers with what was not finished.
 */
export function inTurn(list, work, share, thingOf, each) {
    const used = new Map();
    const waiting = [];
    for (const item of list) {
        const thing = thingOf(item), had = used.get(thing) ?? 0, before = work.spent;
        let from = 0;
        if (had < work.total * share && !work.over) {
            work.share(work.total * share - had);
            from = each(item, 0);
            used.set(thing, had + work.spent - before);
        }
        if (from >= 0)
            waiting.push({ item, from });
    }
    const unfinished = [];
    for (const { item, from } of waiting) {
        work.share(Infinity);
        if (work.over || each(item, from) >= 0)
            unfinished.push(item);
    }
    return unfinished;
}
//# sourceMappingURL=allowance.js.map