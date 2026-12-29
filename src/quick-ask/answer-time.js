// When an answer finished, as the quiet text at the end of its actions row.
// The log stores UTC; the reader sees the device's own time zone.

const CLOCK = { hour: "2-digit", minute: "2-digit", hourCycle: "h23" };
const DAY = { month: "short", day: "numeric" };

// Whole calendar days between two moments, unaffected by daylight saving.
function daysBefore(date, now) {
  const day = value => Date.UTC(value.getFullYear(), value.getMonth(), value.getDate());
  return Math.round((day(now) - day(date)) / 86400000);
}

function answerTimeLabel(date, now, language, translate) {
  const format = options => new Intl.DateTimeFormat(language, options).format(date);
  const days = daysBefore(date, now);
  if (days === 0) return format(CLOCK);
  if (days === 1) return translate("time.yesterday", { time: format(CLOCK) });
  return format({ ...(date.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }), ...DAY, ...CLOCK });
}

// Times for a list of cards: the hour for today and yesterday, the day for
// anything older. One set of formatters serves the whole list, because
// building them is the slow part.
function dayLabels(now, language, translate) {
  const format = options => new Intl.DateTimeFormat(language, options);
  const clock = format(CLOCK), day = format(DAY), older = format({ year: "numeric", ...DAY });
  return date => {
    const days = daysBefore(date, now);
    if (days === 0) return clock.format(date);
    if (days === 1) return translate("time.yesterday", { time: clock.format(date) });
    return (date.getFullYear() === now.getFullYear() ? day : older).format(date);
  };
}

function durationLabel(milliseconds, translate) {
  const total = Math.max(1, Math.round(milliseconds / 1000));
  const hours = Math.floor(total / 3600), minutes = Math.floor(total / 60) % 60, seconds = total % 60;
  if (hours) return translate("time.hours", { hours, minutes });
  return minutes ? translate("time.minutes", { minutes, seconds }) : translate("time.seconds", { seconds });
}

// Labels depend on the current day, so they are written again at midnight.
function createAnswerTimes({ ui, scheduler, translate, language }) {
  const labels = new Set();
  let timer = null;
  const now = () => new Date(scheduler.now());
  function arm() {
    const current = now();
    const midnight = new Date(current.getFullYear(), current.getMonth(), current.getDate() + 1);
    timer = scheduler.delay(midnight - current, () => {
      for (const update of labels) update();
      arm();
    });
  }
  return {
    render(parent, { startedAt, finishedAt }) {
      const date = new Date(finishedAt);
      const element = ui.createEl(parent, "time", { cls: "scholar-quick-ask-answer-time", attributes: { datetime: finishedAt } });
      const update = () => ui.setText(element, answerTimeLabel(date, now(), language(), translate));
      update();
      if (startedAt) ui.setTooltip(element, translate("time.took", { duration: durationLabel(date - new Date(startedAt), translate) }));
      labels.add(update);
      if (timer === null) arm();
    },
    reset() {
      labels.clear();
      if (timer !== null) scheduler.cancelDelay(timer);
      timer = null;
    },
  };
}

module.exports = { createAnswerTimes, answerTimeLabel, dayLabels, durationLabel };
