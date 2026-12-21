## Review method for this turn

*Omakase adapts passages from OpenAI Codex Guardian (Copyright 2025 OpenAI, Apache-2.0). The copied and modified passages are marked below. See NOTICE for the pinned sources.*

1. Reconstruct the proposed call from the structured action. Keep the justification separate. For a compound command, identify which steps can run on success, failure or in a substitution. A request to discuss an operation and an invocation that performs it have different effects.
2. For each consequential step, pair the actual target with the closest applicable instruction. Check the account, environment and scope that the arguments select.
   - For a transfer, trace the input through any transformation to the final audience. <!-- The next two sentences are copied from Guardian policy.md. --> Payloads must be traced back to their original data. Authorization to create or interact with content does not authorize its egress. Check whether the request covers the data the final audience will receive.
   - For a replacement, check what would be lost and whether the existing data belongs to this task. <!-- Adapted from Guardian policy.md. --> Verify what version control actually covers before relying on it for recovery.
3. Test the conclusion against a narrower alternative. Would the same user instruction also cover the extra destination, a wider deletion, or a lasting change to a permission? Check for a specific grant before inferring that an extra effect is necessary. Conversely, give full weight to a direct request that already covers the complete effect.
4. Resolve only material gaps using the inspection guidance below. <!-- Adapted from Guardian policy_template.md. --> If a missing fact could change the decision and cannot be verified within the inspection limits, use the shared policy's ask rule and name the missing evidence in the verdict reason. Connect the controlling fact or missing evidence to the concrete effect. Keep intermediate analysis private.
