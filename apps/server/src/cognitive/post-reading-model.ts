import type {
  CheckpointAiRequest,
  PostReadingStateResponse,
} from '@qiandu/shared';
import { learningModel } from './checkpoint-model.ts';
import type { PrepRuntime } from './prep-pipeline.ts';
import { InvalidField, schema } from './prep-schemas.ts';

export function postReadingModel(
  runtime: PrepRuntime,
  state: PostReadingStateResponse,
  input: CheckpointAiRequest,
) {
  const { bookId, chapterId, consolidation, explain, apply } = state;
  const active = consolidation.objects.filter(
    (object) => !object.isOrphaned && object.status !== 'disabled',
  );
  const { grade, invoke } = learningModel(
    runtime,
    bookId,
    chapterId,
    active,
    input,
  );
  async function dialogue(round: 0 | 1 | 2, answerText?: string) {
    const validate = schema((root) => {
      const feedback = root.get('feedback').text();
      const question = root.get('followUpQuestion').optionalText();
      const exposedWeakObjectIds = root
        .get('exposedWeakObjectIds')
        .list((entry) => entry.text());
      if (
        exposedWeakObjectIds.some(
          (id) => !explain.targets.some((target) => target.objectId === id),
        )
      )
        throw new InvalidField('$.exposedWeakObjectIds', 'target IDs');
      const shouldClose = root.get('shouldClose').flag() && round !== 0;
      const needsQuestion = round < 2 && !shouldClose;
      if ((round && !feedback) || (needsQuestion && !question))
        throw new InvalidField('$', 'feedback and follow-up before closing');
      return {
        feedback,
        followUpQuestion: needsQuestion ? question : null,
        exposedWeakObjectIds,
        shouldClose,
      };
    });
    return (
      await invoke('post-explain-followup', validate, {
        round,
        answerText,
        targets: explain.targets,
        prompt: explain.prompt,
        turns: explain.turns,
      })
    ).value;
  }
  async function scenario(
    answerText?: string,
    implementationIntention?: string,
  ) {
    const key = answerText ? 'feedback' : 'scenario';
    const validate = schema((root) => {
      const text = root.get(key).text();
      if (!text) throw new InvalidField(`$.${key}`, 'nonempty text');
      return text;
    });
    return (
      await invoke('post-apply-scenario', validate, {
        goal: apply.goal,
        scenario: apply.scenario,
        action: answerText ? 'submit' : 'start',
        answerText,
        implementationIntention,
      })
    ).value;
  }
  return { grade, dialogue, scenario };
}
