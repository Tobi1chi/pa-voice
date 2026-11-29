export function createSpeechDetector() {
  let floor = 0.006;
  let speaking = false;
  let attack = 0;
  let quiet = 0;
  let frames = 0;

  return {
    update(rms) {
      frames++;
      if (frames <= 3 && rms < 0.04) {
        const measured = Math.max(0.001, rms);
        floor = frames === 1 ? measured : Math.min(floor, measured);
      }
      if (speaking) {
        quiet = rms < Math.max(0.012, floor * 2) ? quiet + 1 : 0;
        if (quiet < 9) return null;
        quiet = 0;
        speaking = false;
        return false;
      }
      if (rms > Math.max(0.018, floor * 3)) {
        attack++;
        if (attack < 2) return null;
        attack = 0;
        speaking = true;
        return true;
      }
      attack = 0;
      floor += (Math.max(0.001, rms) - floor) * (rms < floor ? 0.12 : 0.025);
      return null;
    },
    reset() {
      floor = 0.006;
      speaking = false;
      attack = 0;
      quiet = 0;
      frames = 0;
    },
  };
}
