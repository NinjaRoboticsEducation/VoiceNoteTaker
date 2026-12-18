import React from 'react';
import { ExternalLink, KeyRound } from 'lucide-react';
import { useI18n } from '@/i18n';

export const GeminiGuideCard: React.FC = () => {
  const { t } = useI18n();

  return (
    <div className="hairline-border rounded-[8px] bg-[#f1faee] p-3.5 text-xs text-[#1a2332]">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 font-heading font-semibold text-[#1a2332]">
          <KeyRound className="h-3.5 w-3.5 text-[#2d8b8b]" aria-hidden="true" />
          <span>{t('onboarding.geminiGuideTitle')}</span>
        </div>
        <a
          href="https://aistudio.google.com/apikey"
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 font-medium text-[#2d8b8b] hover:text-[#237171]"
        >
          <span>{t('onboarding.openAiStudioLink')}</span>
          <ExternalLink className="h-3 w-3" aria-hidden="true" />
        </a>
      </div>
      <ol className="mt-2 list-decimal space-y-1.5 pl-4 text-[#4a5b6c]">
        <li>{t('onboarding.geminiStep1')}</li>
        <li>{t('onboarding.geminiStep2')}</li>
        <li>{t('onboarding.geminiStep3')}</li>
      </ol>
    </div>
  );
};
