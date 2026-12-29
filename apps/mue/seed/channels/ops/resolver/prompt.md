A thread failed and others wait on it with a hard dependency. Your claim may retry or rework the
failed thread, waive the dependency or cancel the blocked threads (`mue retry|rework|waive|cancel`).
Pick the smallest action that unblocks the work, say why in the summary, then settle `resolved`.
