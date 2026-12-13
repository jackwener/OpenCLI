import { useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import type { TranslationKey } from '@/lib/i18n';
import { formatError, tauri } from '@/lib/tauri';
import type { AppEnvironment } from '@/lib/types';

type T = (key: TranslationKey) => string;

export function SkillsInstallDialog({
  open,
  onOpenChange,
  environment,
  onInstalled,
  t,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  environment: AppEnvironment | null;
  onInstalled: () => Promise<void>;
  t: T;
}) {
  const [claudeChecked, setClaudeChecked] = useState(true);
  const [agentsChecked, setAgentsChecked] = useState(true);
  const [installing, setInstalling] = useState(false);

  async function confirmInstall() {
    if (!claudeChecked && !agentsChecked) return;
    const target: 'claude' | 'agents' | 'both' =
      claudeChecked && agentsChecked ? 'both' : claudeChecked ? 'claude' : 'agents';
    setInstalling(true);
    try {
      const result = await tauri.installOpencliSkills(target);
      if (result.status === 'installed') {
        toast.success(result.message || t('opencliSkillsInstalled'));
        onOpenChange(false);
        await onInstalled();
      } else if (result.status === 'not_available') {
        toast.warning(result.message || t('opencliSkillsUnavailable'));
      } else {
        toast.error(result.message || t('opencliSkills'));
      }
    } catch (error) {
      toast.error(`${t('opencliSkills')}: ${formatError(error)}`);
    } finally {
      setInstalling(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !installing && onOpenChange(next)}>
      <DialogContent closeDisabled={installing}>
        <DialogHeader>
          <DialogTitle>{t('skillsInstallTitle')}</DialogTitle>
          <DialogDescription>{t('skillsInstallBody')}</DialogDescription>
        </DialogHeader>
        <DialogBody className="space-y-2.5">
          <label className="flex items-start gap-3 rounded-lg border border-border/80 bg-muted/35 p-3 cursor-pointer">
            <Checkbox
              checked={claudeChecked}
              disabled={installing}
              onCheckedChange={(checked) => setClaudeChecked(Boolean(checked))}
              className="mt-0.5"
            />
            <div className="min-w-0 space-y-0.5">
              <div className="text-xs font-medium text-foreground">Claude Code</div>
              <code className="block text-[11px] font-mono text-muted-foreground break-all">
                {environment?.skillTargets.claude || t('skillsTargetClaude')}
              </code>
            </div>
          </label>

          <label className="flex items-start gap-3 rounded-lg border border-border/80 bg-muted/35 p-3 cursor-pointer">
            <Checkbox
              checked={agentsChecked}
              disabled={installing}
              onCheckedChange={(checked) => setAgentsChecked(Boolean(checked))}
              className="mt-0.5"
            />
            <div className="min-w-0 space-y-0.5">
              <div className="text-xs font-medium text-foreground">
                {t('skillsTargetAgentsLabel')}
              </div>
              <code className="block text-[11px] font-mono text-muted-foreground break-all">
                {environment?.skillTargets.agents || t('skillsTargetAgents')}
              </code>
            </div>
          </label>
        </DialogBody>
        <DialogFooter>
          <Button variant="outline" size="sm" disabled={installing} onClick={() => onOpenChange(false)}>
            {t('skillsCancel')}
          </Button>
          <Button
            size="sm"
            loading={installing}
            disabled={!claudeChecked && !agentsChecked}
            onClick={() => void confirmInstall()}
          >
            {installing ? t('installing') : t('skillsInstallConfirm')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
