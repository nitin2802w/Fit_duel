import { describe, expect, it, vi } from "vitest";
import { PushupSession } from "../src/session";
import { createCompetitionAdapter, type RepEvent } from "../src/index";
import { decodePose, type Pose } from "../replay/landmarks";
import { parseSuite } from "../replay/replay";
import fixture from "../../tests/fixtures/replay.v1.json";

const top = decodePose(fixture.poses.frontTop, "top");
const low = decodePose(fixture.poses.frontDeep, "deep");
const shallow = decodePose(fixture.poses.frontShallow, "shallow");
const missing = decodePose([], "missing");

function modify(pose: Pose, edits: Record<number, Partial<Pose["landmarks"][number][number]>>) {
  const copy = structuredClone(pose);
  for (const [id, changes] of Object.entries(edits)) Object.assign(copy.landmarks[0]![Number(id)]!, changes);
  return copy;
}

function run(width = 640, height = 480) {
  let time = 0;
  const events: RepEvent[] = [];
  const session = new PushupSession({ cameraView: "front", onRepEvent: event => events.push(event) });
  function frame(pose: Pose, delta = 100) {
    time += delta;
    return session.processFrame(time, width, height, () => pose);
  }
  function feed(pose: Pose, n = 4) {
    for (let i = 1; i < n; i++) frame(pose);
    return frame(pose);
  }
  function hold(pose = top) {
    expect(feed(pose, 16).appState).toBe("TRACKING");
  }
  return { session, events, frame, feed, hold };
}

describe("FD-02.8 · solo front view", () => {
  it.each([[640,480],[1280,720],[480,640],[500,500]])("counts once per complete cycle at %i × %i", (w,h) => {
    const { events, feed, hold, session } = run(w,h);
    hold();
    for (let i = 1; i <= 3; i++) {
      expect(feed(low).rep.stage).toBe("down");
      expect(events).toHaveLength(i-1);
      expect(feed(top, 8).rep.count).toBe(i);
    }
    expect(events).toHaveLength(3);
    expect(events[0]).toMatchObject({ valid: true, backAngle: null, invalidReasons: [] });
    expect(events[0]).not.toHaveProperty("roundElapsedMs");
    expect(session.formSummary).toMatchObject({ valid: 3, invalid: 0, completed: 3 });
  });

  it("handles a mirrored image, gradual movement and an uneven camera distance", () => {
    const { hold, frame, events } = run();
    const transform = (pose: Pose) => {
      const copy = structuredClone(pose);
      for (const p of copy.landmarks[0]!) {
        p.x = .90 - .72 * p.x;
        p.y = .12 + .72 * p.y + (p.x - .5) * .08;
      }
      return copy;
    };
    hold(transform(top));
    for (const t of [.08,.21,.38,.55,.73,.92,1,.85,.59,.34,.1,0,0]) {
      const pose = structuredClone(top);
      pose.landmarks[0]!.forEach((p,i) => {
        const end = low.landmarks[0]![i]!;
        p.x += (end.x - p.x) * t;
        p.y += (end.y - p.y) * t;
      });
      frame(transform(pose), 55);
    }
    expect(events.map(e => e.valid)).toEqual([true]);
  });

  it("requires extra shoulder travel with tucked elbows", () => {
    const { hold, feed, events } = run(500,500);
    hold();
    // Projected bends are about 150 degrees when the elbows point away from the camera.
    const tucked = (y: number) => {
      const mid = (y + .8) / 2;
      const outer = .67 + (.8 - y) * .13;
      return modify(low, {11:{y},12:{y},13:{x:outer,y:mid},14:{x:1-outer,y:mid}});
    };
    feed(tucked(.52));
    feed(top);
    feed(tucked(.60));
    feed(top);
    expect(events.map(e => e.valid)).toEqual([false, true]);
  });

  it("waits for both arms to straighten and ignores a single noisy return", () => {
    const { hold, feed, frame, events } = run();
    hold();
    feed(low);
    frame(top);
    feed(low);
    feed(modify(top,{14:{x:.18}}));
    expect(events).toHaveLength(0);
    expect(feed(top).rep.count).toBe(1);
  });

  it("reports one shallow attempt, then recovers and preserves totals on realignment", () => {
    const { hold, feed, events, session } = run();
    hold();
    feed(shallow);
    expect(feed(top).rep.feedback).toBe("Go lower");
    expect(events[0]?.invalidReasons).toEqual(["shallow"]);
    feed(low);
    feed(top);
    feed(low);
    session.realign();
    expect(feed(low).appState).toBe("ALIGN");
    hold();
    expect(feed(top).rep.count).toBe(1);
    expect(session.formSummary).toMatchObject({ valid: 1, shallow: 1, completed: 2, formAccuracy: .5 });
  });

  it.each([11,12,13,14,15,16])("restarts the hold if joint %i is obscured", i => {
    const { feed, frame } = run();
    feed(top, 15);
    expect(frame(modify(top, { [i]: { visibility: .49 } })).detected).toBe(false);
    expect(frame(top).calibrationProgress).toBe(0);
    expect(feed(top, 14).appState).toBe("ALIGN");
    expect(frame(top).appState).toBe("TRACKING");
  });

  const standing = modify(top, {
    23: {x:.56,y:.70,visibility:1}, 24: {x:.44,y:.70,visibility:1},
    25: {x:.58,y:.95,visibility:1},
  });
  it.each([
    ["standing",standing], ["bent arms",low], ["one arm missing",modify(top,{14:{visibility:0}})],
    ["cropped wrist",modify(top,{15:{y:1.1}})], ["bad coordinates",modify(top,{13:{x:NaN}})],
    ["side view",decodePose(fixture.poses.top, "side")],
    ["crossed arms",modify(top,{15:{x:.30},16:{x:.70}})],
  ] as const)("prevents calibration with %s", (_,pose) => {
    const { feed } = run();
    expect(feed(pose, 22)).toMatchObject({ appState: "ALIGN", calibrationProgress: 0 });
  });

  it("ignores noise, isolated bad frames, hand movement, arm curls and standing", () => {
    const { hold, feed, frame, events } = run();
    hold();
    feed(top, 30);
    frame(low);
    feed(top);
    feed(modify(top,{13:{x:.8},14:{x:.2}}));
    feed(top);
    feed(modify(low, {15:{y:.58},16:{y:.58}}));
    feed(top);
    feed(low);
    frame(standing);
    feed(top);
    expect(events).toEqual([]);
    feed(low);
    expect(feed(top).rep.count).toBe(1);
  });

  it.each([[150,1],[151,0]])("applies the visibility grace at %i ms", (delta,score) => {
    const { hold, feed, frame, events } = run();
    hold();
    feed(low);
    frame(missing);
    frame(top, delta);
    expect(feed(top).rep.count).toBe(score);
    expect(events).toHaveLength(score);
  });

  it("breaks an attempt after a freeze and recalibrates after long gaps without losing reps", () => {
    const { hold, feed, frame, events } = run();
    hold();
    feed(low);
    feed(top);
    feed(low);
    expect(frame(low,501).rep.feedback).toBe("Return to straight arms");
    expect(feed(top).rep.count).toBe(1);
    expect(frame(top,1501).appState).toBe("ALIGN");
    hold();
    expect(events).toHaveLength(1);
    expect(feed(top).rep.count).toBe(1);
  });

  it("skips duplicate timestamps and invalid frame dimensions before calling the detector", () => {
    const { session } = run();
    const detect = vi.fn(() => top);
    const result = session.processFrame(50,640,480,detect);
    expect(session.processFrame(50,640,480,detect)).toBe(result);
    expect(session.processFrame(150,0,480,detect).detected).toBe(false);
    expect(detect).toHaveBeenCalledTimes(1);
  });

  it("keeps front view out of competition and rejects missing back angles on the wire", () => {
    // @ts-expect-error Competition cannot opt into front view, including from JavaScript.
    expect(() => new PushupSession({mode:"competition", cameraView:"front"})).toThrow("solo");
    const { hold, feed, session, events } = run();
    hold();
    expect(() => session.startRound({ goAtMs:2000 })).toThrow("competition");
    feed(low);
    feed(top);
    const convert = createCompetitionAdapter({ matchId:"00000000-0000-4000-8000-000000000000", epoch:1 });
    expect(convert({ ...events[0]!, roundElapsedMs:100 })).toBeNull();
    expect(() => parseSuite({ ...fixture, cases:[{...fixture.cases[0],cameraView:"front",goAtMs:2000}] })).toThrow("solo");
  });
});
