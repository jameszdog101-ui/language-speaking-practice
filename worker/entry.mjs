import { WorkflowEntrypoint } from 'cloudflare:workers';
import worker, { hash } from './index.mjs';
import { generateVocabularyBatch, mergeKnownCards, selectKnownCardsForBatch } from './gemini.mjs';
import { assertVocabularyLease, finishVocabulary, loadVocabularyJob, saveVocabularyJob } from './learning.mjs';

export class VocabularyWorkflow extends WorkflowEntrypoint {
  async run(event, step) {
    const job = event.payload;
    try {
      const loaded = await step.do('Load vocabulary job', {
        retries: { limit: 0, delay: '1 second' },
        timeout: '1 minute',
      }, () => loadVocabularyJob(this.env, job));
      let knownCards = loaded.initialKnownCards || [];
      const batchOutputs = [];
      for (let index = 0; index < loaded.batches.length; index++) {
        const batch = loaded.batches[index];
        const batchKnown = selectKnownCardsForBatch(knownCards, batch, loaded.assignment.language);
        const batchOutput = await step.do(`Generate vocabulary batch ${index + 1}/${loaded.batches.length}`, {
          retries: { limit: 0, delay: '1 second' },
          timeout: '3 minutes',
        }, async () => {
          if (index > 0) await assertVocabularyLease(this.env, job);
          return generateVocabularyBatch(this.env, job.teacherId, loaded.assignment, batch, batchKnown);
        });
        batchOutputs.push(batchOutput);
        knownCards = mergeKnownCards(knownCards, batchOutput.flatMap(entry => entry.cards), loaded.assignment.language);
      }
      return await step.do('Save vocabulary cards', {
        retries: { limit: 0, delay: '1 second' },
        timeout: '2 minutes',
      }, () => saveVocabularyJob(this.env, job, loaded.assignment, loaded.questions, batchOutputs, hash));
    } catch (error) {
      const problem = /assignment_revision_conflict/.test(String(error))
        ? '生成期間作業已有更新，請重新讀取。'
        : error.message || '語塊卡生成失敗，請重試。';
      await step.do('Record generation failure', async () => {
        await finishVocabulary(this.env, job.assignmentId, job.lease, problem);
        return null;
      });
      return { published: false };
    }
  }
}

export default worker;
