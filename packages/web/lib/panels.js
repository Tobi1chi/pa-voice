export function followCaptions(log) {
  const atEnd = () => log.scrollHeight - log.scrollTop - log.clientHeight <= 1;
  let pinned = atEnd();
  let height = log.clientHeight;
  const scrollToEnd = () => {
    height = log.clientHeight;
    if (pinned) log.scrollTop = log.scrollHeight;
  };
  log.addEventListener("scroll", () => { pinned = atEnd(); });
  new ResizeObserver(scrollToEnd).observe(log);

  return (update) => {
    if (log.clientHeight === height) pinned = atEnd();
    update();
    scrollToEnd();
  };
}

export function taskCardText(task) {
  const request = task.request.replace(/\s+/gu, " ").trim();
  const progress = task.result || task.state === "cancelled" || task.state === "failed"
    ? ""
    : task.progress ?? "";
  return { request, progress };
}
