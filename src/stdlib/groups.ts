import concurrency from "./concurrency";
import dataVisualizer from "./dataVisualizer";
import linkedList from "./linked-list";
import list from "./list";
import math from "./math";
import misc from "./misc";
import pairmutator from "./pairmutator";
import parser from "./parser";
import stream from "./stream";
import type { Group } from "./utils";

export const CHAPTER_GROUPS: Record<number, Group[]> = {
  1: [misc, math],
  2: [misc, math, linkedList],
  3: [misc, math, linkedList, list, pairmutator, stream],
  4: [misc, math, linkedList, list, pairmutator, stream, parser],
};

export const VARIANT_GROUPS: Record<number, Group[]> = Object.fromEntries(
  Object.entries(CHAPTER_GROUPS).map(([chapter, groups]) => [
    chapter,
    Number(chapter) >= 2 ? [...groups, dataVisualizer] : [...groups],
  ]),
);

export const CONCURRENT_GROUPS_3: Group[] = [...VARIANT_GROUPS[3], concurrency];
