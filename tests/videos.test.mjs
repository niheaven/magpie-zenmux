import assert from "node:assert/strict";
import { test } from "node:test";
import { endpoints } from "../src/options.mjs";
import { answerVideo, VIDEOS_PATH } from "../src/routing.mjs";
import { pollVideo, startVideo, videoID } from "../src/videos.mjs";

const URLS = endpoints("https://zenmux.test", "https://models.test");
const ENTRY = {
  id: "google/veo-3",
  outputs: ["video"],
  supported_apis: ["videos"],
};

test("starting a native video task posts the translated body and returns a plugin task id", async () => {
  const calls = [];
  const send = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return Response.json({ id: "upstream-task-1", status: "queued", model: ENTRY.id });
  };
  const started = await startVideo(
    send,
    [ENTRY],
    { model: ENTRY.id, prompt: "a cat surfing", size: "1280x720", seconds: 5 },
    AbortSignal.timeout(1000),
    URLS,
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, URLS.openai + "/videos");
  assert.equal(calls[0].init.method, "POST");
  assert.deepEqual(calls[0].body, {
    model: ENTRY.id,
    content: [{ type: "text", text: "a cat surfing" }],
    resolution: "720p",
    ratio: "16:9",
    duration: 5,
  });
  assert.match(started.id, /^zmx-/);
  assert.equal(started.object, "video");
  assert.equal(started.status, "queued");
  assert.equal(started.model, ENTRY.id);
});

test("polling a video task reads the id's own upstream task and maps its status", async () => {
  const calls = [];
  const send = async (url, init) => {
    calls.push({ url, init });
    return Response.json({ id: "upstream-task-1", status: "running", model: ENTRY.id });
  };
  const id = decodeURIComponent(videoID(ENTRY.id, "videos", "upstream-task-1"));
  const state = await pollVideo(send, URLS, id, AbortSignal.timeout(1000));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, URLS.openai + "/videos/upstream-task-1");
  assert.equal(calls[0].init.method, "GET");
  assert.equal(state.status, "in_progress");
  assert.equal(state.progress, undefined);

  await assert.rejects(pollVideo(send, URLS, "not-a-task", AbortSignal.timeout(1000)), /not the id of a video/);
});

test("answerVideo routes a GET poll and refuses a malformed id as a 400", async () => {
  const send = async () => Response.json({ id: "upstream-task-1", status: "succeeded", model: ENTRY.id });
  const id = videoID(ENTRY.id, "videos", "upstream-task-1");
  const url = new URL(URLS.openai + "/videos/" + encodeURIComponent(id));
  assert.ok(VIDEOS_PATH.test(url.pathname));
  const response = await answerVideo(send, [ENTRY], new Request(url, { method: "GET" }), url, URLS);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).status, "completed");

  const bad = new URL(URLS.openai + "/videos/not-a-task");
  const refused = await answerVideo(send, [ENTRY], new Request(bad, { method: "GET" }), bad, URLS);
  assert.equal(refused.status, 400);
  assert.match((await refused.json()).error.message, /not the id of a video/);
});
