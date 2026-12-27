import type {
  ReviewQueueSummaryResponse,
  ReviewUpcomingResponse,
} from '@qiandu/shared';
import { VacationBufferBar } from './VacationBufferBar.tsx';
import { ReviewUpcomingSection } from './ReviewUpcomingSection.tsx';

interface Props {
  summary: ReviewQueueSummaryResponse | null;
  upcoming: ReviewUpcomingResponse | null;
  currentQuestionOpen: boolean;
  busy: boolean;
  tzOffset: number;
  onRefresh: () => void | Promise<void>;
  onError: (message: string) => void;
}

export function ReviewQueueOverview({
  summary,
  upcoming,
  currentQuestionOpen,
  busy,
  tzOffset,
  onRefresh,
  onError,
}: Props) {
  if (currentQuestionOpen) return null;
  return (
    <>
      {summary && (
        <VacationBufferBar
          freezeState={summary.freezeState}
          busy={busy}
          onRefresh={onRefresh}
          onError={onError}
        />
      )}
      <ReviewUpcomingSection upcoming={upcoming} tzOffset={tzOffset} />
    </>
  );
}
