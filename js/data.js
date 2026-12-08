"use strict";

// 按章节顺序排列题库：{id, section, name, chapter, chapterName, questions}。
// 题目结构：{k, t, s, o, a, src, an}。k 是稳定的「题库 ID#题号」，o 是选项键到文本的映射。
// t 支持 single、multiple、judge、fill。判断题答案用「对」或「错」，多选答案用字母串，
// 填空答案用数组，缺少答案时用 null。src 是答案来源，an 是解析。
const QUIZ_BANKS = [];
