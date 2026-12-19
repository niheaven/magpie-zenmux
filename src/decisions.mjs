// System One / Decisions translation for decision-only models, ported from
// ZenMux's API shapes: System One takes objects for instructions and criteria,
// OpenAI's Decisions API takes strings and returns numeric level answers.

import { isRecord } from "./validation.mjs";

const SYSTEM_ONE_FIELDS = ["model", "state", "questions", "images"];

function orderedObject(value) {
  if (!isRecord(value)) return undefined;
  return { keys: Object.keys(value), values: Object.values(value) };
}

function isJsonObjects(value) {
  if (isRecord(value)) return true;
  return Array.isArray(value) && value.length > 0 && value.every(isRecord);
}

function criteriaOf(criteria) {
  if (Array.isArray(criteria) && criteria.length > 0) {
    return {
      names: criteria.map((entry) => {
        if (isRecord(entry)) {
          const label = entry.label ?? entry.name ?? entry.value;
          return typeof label === "string" ? label : JSON.stringify(entry);
        }
        return String(entry);
      }),
      descriptions: criteria.map((entry) => {
        if (isRecord(entry) && typeof entry.description === "string") return entry.description;
        return "";
      }),
      written: criteria,
    };
  }
  const ordered = orderedObject(criteria);
  if (!ordered || ordered.keys.length === 0) return undefined;
  return {
    names: ordered.keys,
    descriptions: ordered.values.map((value) => {
      if (typeof value === "string") return value;
      if (value === null) return "";
      return JSON.stringify(value);
    }),
    written: ordered.values,
  };
}

function asText(value) {
  if (typeof value === "string") return value;
  return JSON.stringify(value);
}

function noulInstructions(question) {
  const instructions = asText(question.instructions ?? "");
  const criteria = question.criteria;
  if (!isRecord(criteria)) return instructions;
  const said = [];
  for (const [key, word] of [
    ["true", "Yes"],
    ["false", "No"],
  ]) {
    if (criteria[key] === undefined || criteria[key] === null || criteria[key] === "") continue;
    said.push(word + ": " + asText(criteria[key]));
  }
  return [instructions, ...said].filter((part) => part !== "").join("\n");
}

function asDecisions(request) {
  for (const key of Object.keys(request)) {
    if (!SYSTEM_ONE_FIELDS.includes(key)) {
      throw new Error(
        '"' + key + '" has no counterpart in OpenAI\'s Decisions API, which the model answers',
      );
    }
  }
  const images = Array.isArray(request.images) ? request.images : [];
  if (request.state === undefined || request.state === null) {
    throw new Error("a System One request with no state: Decisions asks its questions of an input");
  }
  const parts = [];
  let text;
  if (typeof request.state === "string") {
    text = request.state;
    parts.push({ type: "input_text", text });
  } else if (isJsonObjects(request.state)) {
    parts.push({ type: "input_json", data: request.state });
  } else {
    parts.push({ type: "input_text", text: JSON.stringify(request.state) });
  }
  for (const image of images) parts.push({ type: "input_image", image_url: image });
  const input =
    images.length === 0 && text !== undefined && text !== ""
      ? text
      : [{ type: "message", role: "user", content: parts }];

  const ordered = orderedObject(request.questions);
  if (!ordered || ordered.keys.length === 0) {
    throw new Error('"questions" is an object of questions by name');
  }
  const levels = {};
  const questions = ordered.keys.map((name, index) => {
    const question = ordered.values[index];
    if (!isRecord(question)) throw new Error("questions." + name + " is not a question");
    const out = { name, instructions: asText(question.instructions) };
    const options = question.criteria ?? question.choices;
    switch (question.type) {
      case "noul":
      case "boolean":
        out.type = "predicate";
        out.instructions = noulInstructions(question);
        break;
      case "choice": {
        const criteria = criteriaOf(options);
        if (!criteria) {
          throw new Error(
            "questions." + name + ": its criteria are neither a list of names nor an object of them",
          );
        }
        out.type = "choice";
        out.choices = criteria.names.map((value, index2) => {
          const choice = { value };
          if (criteria.descriptions[index2]) choice.description = criteria.descriptions[index2];
          return choice;
        });
        break;
      }
      case "score": {
        const criteria = criteriaOf(options);
        if (!criteria) {
          throw new Error(
            "questions." + name + ": its criteria are neither a list of names nor an object of them",
          );
        }
        levels[name] = criteria.written;
        out.type = "score";
        out.levels = criteria.names.map((label, index2) => {
          const level = { label };
          if (criteria.descriptions[index2]) level.description = criteria.descriptions[index2];
          return level;
        });
        break;
      }
      default:
        throw new Error(
          "questions." +
            name +
            ' is a "' +
            question.type +
            '" question, which OpenAI\'s Decisions API has no counterpart for (it asks predicate, choice and score)',
        );
    }
    return out;
  });
  return { request: { model: request.model, input, questions }, keys: ordered.keys, levels };
}

function asSystemOne(answer, keys, levels) {
  if (!isRecord(answer) || !Array.isArray(answer.answers)) {
    throw new Error("ZenMux's answer is not a Decisions answer");
  }
  const text = (value) => (typeof value === "string" ? value : JSON.stringify(value));
  const answers = {};
  answer.answers.forEach((one, index) => {
    if (!isRecord(one)) return;
    const name = typeof one.name === "string" && one.name !== "" ? one.name : (keys[index] ?? "");
    switch (one.type) {
      case "predicate":
        answers[name] = { type: "noul", noul: one.probability };
        break;
      case "choice": {
        const probabilities = {};
        for (const entry of one.probabilities ?? []) {
          if (isRecord(entry)) probabilities[text(entry.value)] = entry.probability;
        }
        answers[name] = {
          type: "choice",
          choice: text(one.choice),
          confidence: one.confidence,
          probabilities,
        };
        break;
      }
      case "score": {
        const asked = levels[name] ?? [];
        const legend = {};
        asked.forEach((level, index) => {
          legend[String(index)] = level;
        });
        const probabilities = {};
        for (const entry of one.probabilities ?? []) {
          if (!isRecord(entry)) continue;
          const index = Number(entry.value);
          const key =
            Number.isInteger(index) && index >= 0
              ? String(index)
              : typeof entry.label === "string"
                ? entry.label
                : text(entry.value);
          probabilities[key] = entry.probability;
        }
        answers[name] = {
          type: "score",
          score: one.score,
          confidence: one.confidence,
          legend,
          probabilities,
        };
        break;
      }
      default:
        answers[name] = { type: one.type };
    }
  });
  const usage = isRecord(answer.usage) ? answer.usage : {};
  return {
    model: answer.model,
    answers,
    usage: {
      input_tokens: usage.input_tokens ?? 0,
      output_tokens: usage.output_tokens ?? 0,
    },
  };
}

export async function answerDecision(send, model, request, urls, api) {
  if (api === "systemone") {
    const response = await send(urls.openai + "/systemone", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(request),
    });
    return { status: response.status, body: await response.text() };
  }
  let translated;
  try {
    translated = asDecisions(request);
  } catch (error) {
    return {
      status: 400,
      body: JSON.stringify({ error: { message: error?.message ?? String(error) } }),
    };
  }
  const response = await send(urls.openai + "/decisions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(translated.request),
  });
  const said = await response.text();
  if (!response.ok) return { status: response.status, body: said };
  let answer;
  try {
    answer = asSystemOne(JSON.parse(said), translated.keys, translated.levels);
  } catch (error) {
    return {
      status: 502,
      body: JSON.stringify({ error: { message: error?.message ?? String(error) } }),
    };
  }
  return { status: 200, body: JSON.stringify(answer) };
}
