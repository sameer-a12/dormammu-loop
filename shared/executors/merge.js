
export const merge = Object.freeze({
  minParents: 2,
  shouldSkip(node, parentRuns) {
    return !parentRuns.some((run) => run.followed);
  },

  execute(input, config, context) {
    const outputs = {};
    const failed = [];
    const skipped = [];

    for (const parent of context.parents) {
      if (parent.followed) {
        outputs[parent.nodeId] = Object.hasOwn(input, parent.nodeId) ? input[parent.nodeId] : null;
      } else if (parent.state === 'failed') {
        failed.push(parent.nodeId);
      } else {
        skipped.push(parent.nodeId);
      }
    }

    return { outputs, failed, skipped };
  },
});
