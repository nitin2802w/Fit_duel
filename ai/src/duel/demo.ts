import { LocalRoom, type Seat } from "./mockServer.js";
import { Simulation, type Action } from "./simulation.js";

// Commands use simulated time so a slow frame or background tab can't reorder them.
type Step = [number, Seat, Action, boolean?];
const steps: Step[] = [
  [800, 1, "ready"], [2400, 2, "ready"],
  [5500, 1, "top"], [5500, 2, "top"],
  [8000, 1, "rep"], [10600, 2, "rep"], [12500, 1, "rep"], [15200, 2, "shallow"],
  [17500, 1, "rep"], [19400, 2, "rep"], [22300, 1, "rep", true], // lose receipt
  [24500, 2, "rep"], [28300, 2, "rep"], [30000, 1, "reconnect"], [32600, 1, "top"],
  [35000, 2, "rep"], [37500, 1, "rep"], [40100, 2, "weak"], [43500, 1, "rep"],
  [46900, 2, "rep"], [49700, 1, "rep"], [52200, 2, "rep"], [55400, 1, "rep"],
  [58700, 2, "rep"], [61500, 1, "rep"], [64200, 1, "rep"],
];

export class Demo {
  readonly game: Simulation;
  private index = 0;

  constructor(private start: number) {
    const room = new LocalRoom(start);
    this.game = new Simulation(room.join(room.code, start)!, start);
  }

  advance(now: number) {
    while (this.index < steps.length) {
      const [at, seat, action, lost] = steps[this.index]!;
      if (now < this.start + at) break;
      this.game.act(seat, action, this.start + at, lost);
      this.index++;
    }
    this.game.tick(now);
  }
}
