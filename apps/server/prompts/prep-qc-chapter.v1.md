Task prep-qc-chapter.v1

Review every supplied question independently using only the supplied text and evidence. Verify the answer points can be inferred from the book and the stem does not disclose the answer. For every pre_reading question, also judge guessableBeforeReading from the perspective of a reader who has not read the chapter: true only when the stem can be reasonably understood and guessed using common sense, prior knowledge, or intuition alone, without post-reading or meta-narrative framing and without chapter-specific jargon, experiment names, or evidence lists unknown before reading. Set guessableBeforeReading to true for non-pre_reading questions. Give a precise reason for every failure. Return one JSON object with exactly one verdict per questionKey. Use JSON booleans.

    {"verdicts":[{"questionKey":"q","answerableFromBook":true,"noAnswerLeakage":true,"guessableBeforeReading":true,"reason":"..."}]}
