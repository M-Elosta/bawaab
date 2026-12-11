import { describe, expect, it } from "vitest";
import {
  capRawReply,
  describeFields,
  MAX_RAW_REPLY,
  normalizeAndrewId,
  parseReply,
  parseYear,
  westernDigits,
} from "../src/core/parser.ts";

const YEAR = 2026;

describe("parseReply", () => {
  it("reads the exact template", () => {
    const r = parseReply("Name: Ahmed Ali\nAndrew ID: aali\nGraduation year: 2027", YEAR);
    expect(r).toMatchObject({ name: "Ahmed Ali", andrewId: "aali", gradYear: 2027, problems: [], labeled: ["name", "andrewId", "gradYear"] });
  });

  it("handles extra spaces, odd case, dashes and Windows line endings", () => {
    const r = parseReply("   NAME   -   Ahmed    Ali  \r\n  andrewid :  AALI \r\n GRAD YEAR-2027  ", YEAR);
    expect(r).toMatchObject({ name: "Ahmed Ali", andrewId: "aali", gradYear: 2027, problems: [] });
  });

  it("accepts the short labels 'andrew' and 'year'", () => {
    const r = parseReply("name: Sara\nandrew: skhan\nyear: 28", YEAR);
    expect(r).toMatchObject({ andrewId: "skhan", gradYear: 2028, problems: [] });
  });

  it("converts Arabic-Indic digits in the year", () => {
    expect(parseReply("Name: Omar\nAndrew ID: omar1\nGraduation year: ٢٠٢٧", YEAR).gradYear).toBe(2027);
  });

  it("strips @andrew.cmu.edu, @cmu.edu and a leading @", () => {
    expect(parseReply("Andrew ID: aali@andrew.cmu.edu", YEAR).andrewId).toBe("aali");
    expect(parseReply("Andrew ID: AAli@CMU.EDU", YEAR).andrewId).toBe("aali");
    expect(parseReply("Andrew ID: @aali", YEAR).andrewId).toBe("aali");
  });

  it("lists missing lines as problems", () => {
    const r = parseReply("Name: Ahmed Ali", YEAR);
    expect(r.name).toBe("Ahmed Ali");
    expect(r.problems).toEqual(["andrewId", "gradYear"]);
  });

  it("treats wrong labels as missing", () => {
    const r = parseReply("Full name: Ahmed\nStudent number: aali\nClass: 2027", YEAR);
    expect(r.problems).toEqual(["name", "andrewId", "gradYear"]);
    expect(r.labeled).toEqual([]);
  });

  it("treats invalid values as problems", () => {
    const r = parseReply("Name: A\nAndrew ID: 1abc\nGraduation year: 2019", YEAR);
    expect(r.problems).toEqual(["name", "andrewId", "gradYear"]);
  });

  it("rejects years outside current year to current year + 6", () => {
    expect(parseYear("2026", YEAR)).toBe(2026);
    expect(parseYear("2032", YEAR)).toBe(2032);
    expect(parseYear("2033", YEAR)).toBeUndefined();
    expect(parseYear("2025", YEAR)).toBeUndefined();
    expect(parseYear("202", YEAR)).toBeUndefined();
    expect(parseYear("class of '27", YEAR)).toBe(2027);
  });

  it("takes the value from the next line when the label line is empty", () => {
    const r = parseReply("Name:\nAhmed Ali\nAndrew ID:\naali\nGraduation year:\n2027", YEAR);
    expect(r).toMatchObject({ name: "Ahmed Ali", andrewId: "aali", gradYear: 2027, problems: [] });
  });

  it("ignores WhatsApp bold markers, bullets and invisible direction marks", () => {
    const r = parseReply("*Name:* Ahmed Ali\n- Andrew ID: ‏aali‎\n• Graduation year: *2027*", YEAR);
    expect(r).toMatchObject({ name: "Ahmed Ali", andrewId: "aali", gradYear: 2027, problems: [] });
  });

  it("keeps Arabic names", () => {
    expect(parseReply("Name: أحمد علي", YEAR).name).toBe("أحمد علي");
  });

  it("uses the first value when a label repeats", () => {
    expect(parseReply("Name: First\nName: Second", YEAR).name).toBe("First");
  });

  it("caps names at 80 characters", () => {
    expect(parseReply(`Name: ${"a".repeat(81)}`, YEAR).problems).toContain("name");
    expect(parseReply(`Name: ${"a".repeat(80)}`, YEAR).name).toHaveLength(80);
  });

  it("handles a 2000-character reply", () => {
    const filler = "x".repeat(1900);
    const text = `Name: Ahmed Ali\nAndrew ID: aali\nGraduation year: 2027\n${filler}`;
    expect(text.length).toBeGreaterThan(1950);
    expect(parseReply(text, YEAR).problems).toEqual([]);
    expect(capRawReply(text)).toHaveLength(MAX_RAW_REPLY);
  });

  it("reads the intro's own line, with its hint in brackets", () => {
    const r = parseReply("Name: Ahmed Ali\nAndrew ID (the part before @andrew.cmu.edu): aali\nGraduation year: 2027", YEAR);
    expect(r).toMatchObject({ andrewId: "aali", problems: [] });
  });

  it("accepts 'ID' as a label for the Andrew ID", () => {
    expect(parseReply("ID: aali", YEAR).andrewId).toBe("aali");
    expect(parseReply("id - aali", YEAR).andrewId).toBe("aali");
  });

  it("rejects a student ID number and removes it from the text to store", () => {
    const r = parseReply("Name: Ahmed Ali\nID: 1002475325\nGraduation year: 2027", YEAR);
    expect(r.andrewId).toBeUndefined();
    expect(r.problems).toEqual(["andrewId"]);
    expect(r.labeled).toContain("andrewId");
    expect(r.redacted).not.toContain("1002475325");
    expect(r.redacted).toContain("ID: [number removed]");
    expect(r.redacted).toContain("Name: Ahmed Ali");
  });

  it("removes ID numbers written in Arabic digits or on the next line", () => {
    expect(parseReply("Andrew ID: ١٠٠٢٤٧٥٣٢٥", YEAR).redacted).toBe("Andrew ID: [number removed]");
    expect(parseReply("Andrew ID:\n1002475325", YEAR).redacted).toBe("Andrew ID:\n[number removed]");
  });

  it("leaves numbers on other lines alone", () => {
    expect(parseReply("Name: Ahmed\nGraduation year: 2027", YEAR).redacted).toContain("2027");
  });

  it("marks chit-chat as no labels at all", () => {
    for (const text of ["Wait give me a bit", "I'm on a phone call", "ok", "id like to join please", "Thanks!"]) {
      expect(parseReply(text, YEAR).labeled).toEqual([]);
    }
  });

  it("does not choke on an empty message", () => {
    expect(parseReply("", YEAR).problems).toEqual(["name", "andrewId", "gradYear"]);
  });
});

describe("normalizeAndrewId", () => {
  it("requires a letter first and 2 to 20 characters", () => {
    expect(normalizeAndrewId("a1")).toBe("a1");
    expect(normalizeAndrewId("a")).toBeUndefined();
    expect(normalizeAndrewId("a".repeat(21))).toBeUndefined();
    expect(normalizeAndrewId("ahmed ali")).toBeUndefined();
    expect(normalizeAndrewId("<script>")).toBeUndefined();
  });
});

describe("helpers", () => {
  it("converts Persian digits too", () => {
    expect(westernDigits("۲۰۲۷")).toBe("2027");
  });

  it("describes fields for the re-ask message", () => {
    expect(describeFields(["andrewId"])).toBe("your Andrew ID");
    expect(describeFields(["andrewId", "gradYear"])).toBe("your Andrew ID and graduation year");
    expect(describeFields(["name", "andrewId", "gradYear"])).toBe("your name, Andrew ID and graduation year");
  });
});
