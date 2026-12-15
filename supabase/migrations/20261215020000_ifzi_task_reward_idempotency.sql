-- Prevent concurrent duplicate credits for the same user's exact task proof.
-- Historical/rejected submissions remain untouched.
CREATE UNIQUE INDEX IF NOT EXISTS task_submissions_user_task_proof_active_uidx
ON public.task_submissions (user_id, task_key, proof_url)
WHERE status IN ('pending', 'approved');
