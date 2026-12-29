import { describe, expect, it } from "vitest";
import {
  isExplicitVoiceCorrection,
  isVoiceCorrection,
  parseVoiceAnswer,
} from "@/lib/recorder/voice-answer";

describe("parseVoiceAnswer", () => {
  it.each([
    "yes",
    "Yeah!",
    "YEP",
    "yup",
    "Yes it is.",
    "yes, it's a defect",
    "Yes it's a bug.",
    "yes, that's correct",
    "yes that is correct",
    "yes, definitely",
    "yes of course",
    "of course it is",
    "of course it's a defect",
    "that's correct",
    "that's a bug",
    "That is definitely a defect.",
    "it is an issue",
    "Correct",
    "of course",
  ])("reads %j as yes", (text) => {
    expect(parseVoiceAnswer(text)).toBe("yes");
  });

  it.each([
    "no",
    "No.",
    "Nope",
    "nah",
    "no it's not",
    "No, it's not.",
    "no it is not",
    "no that's not a bug",
    "no it isn't",
    "no that isn't a bug",
    "no, that isn't a defect",
    "that isn't a bug",
    "that's expected",
    "That's expected.",
    "working as expected",
    "that's by design",
    "not a defect",
    "That's not a bug.",
    "It's not an issue.",
  ])("reads %j as no", (text) => {
    expect(parseVoiceAnswer(text)).toBe("no");
  });

  it.each([
    "skip",
    "Skip this one.",
    "skip it",
    "skip this question please",
    "skip it please",
    "never mind",
  ])("reads %j as skipped", (text) => {
    expect(parseVoiceAnswer(text)).toBe("skipped");
  });

  it.each([
    ["yes, no wait, no", "no"],
    ["no wait, yes", "yes"],
    ["yes, actually no", "no"],
    ["no, I mean yes, it's a bug", "yes"],
    ["wait, no", "no"],
    ["yes, sorry, I meant no", "no"],
    ["yes, actually no, it's expected", "no"],
    ["actually, yes, it's a defect", "yes"],
    ["yes, no wait, actually yes", "yes"],
    ["scratch that, no", "no"],
    ["correction: yes", "yes"],
    ["no, make that yes", "yes"],
    ["change that, no", "no"],
    ["change my last answer to yes", "yes"],
    ["change my answer to no", "no"],
    ["change that to yes", "yes"],
    ["no, wait, yes, wait, no", "no"],
    ["yes, wait, it's not a bug", "no"],
  ] as const)("takes the final corrected verdict in %j", (text, verdict) => {
    expect(parseVoiceAnswer(text)).toBe(verdict);
  });

  it.each([
    "",
    "   ",
    "I tested the yes button.",
    "The no option works fine.",
    "There is no error in the console.",
    "Yes, but let me check the other page first.",
    "I clicked yes and nothing happened.",
    "maybe",
    "I don't know",
    "not sure",
    "No way",
    "The bug is in the checkout flow.",
    "skip the intro and test",
    "yes or no?",
    "yes no",
    "no, it's not working",
    "wait for the page to load",
    "actually the button works",
    "sorry about that",
    "yes wait",
    "change that",
    "change my last answer",
    "change my mind about the button",
    "next",
    "next question",
    "the next screen looks fine",
    "pass",
    "pass on this one",
  ])("ignores %j", (text) => {
    expect(parseVoiceAnswer(text)).toBeNull();
  });
});

describe("isVoiceCorrection", () => {
  it.each([
    "yes, actually no",
    "no wait, no",
    "yes, sorry, I meant no",
    "no, I mean yes",
    "no, I meant yes",
    "scratch that, yes",
    "correction: no",
    "no, make that yes",
    "change that, no",
    "change my last answer to yes",
  ])("detects correction language in %j", (text) => {
    expect(isVoiceCorrection(text)).toBe(true);
  });

  it.each([
    "yes",
    "no",
    "no, it's not working",
    "I clicked yes and nothing happened",
    "yes no",
    "sorry, yes",
    "wait, yes",
    "actually, yes",
    "actually, no",
    "wait, no",
    "sorry, no",
    "yes, sorry",
  ])("does not treat %j as an explicit correction", (text) => {
    expect(isVoiceCorrection(text)).toBe(false);
  });
});

describe("isExplicitVoiceCorrection", () => {
  it.each([
    "no, I meant no",
    "no, I mean yes",
    "scratch that, no",
    "correction: yes",
    "change that, no",
    "change my last answer to yes",
    "yes, sorry, I meant no",
  ])("detects explicit correction intent in %j", (text) => {
    expect(isExplicitVoiceCorrection(text)).toBe(true);
  });

  it.each([
    "yes, actually no",
    "no wait, no",
    "sorry, yes",
    "wait, yes",
    "actually, no",
    "yes",
    "no",
  ])("does not treat %j as explicit correction intent", (text) => {
    expect(isExplicitVoiceCorrection(text)).toBe(false);
  });
});
