# Staff database draft disposition

Keep the reviewed versions of the five server database test and fixture files and two Vitest configs from `89e9b1f79b209a365cd8faabf8d695f8d3b44c66`. Do not blend the superseded drafts back in. The reviewed suites keep seeded refusal checks separate from capability transitions, run writes on disposable clones, and check that a second tenant cannot read the matching grant, event, audit, or document rows. The two versions of the seeded Vitest config had the same content.

The independent database runs at `bdd73b010d52e7b655b8f4a3b1531e23a5c8eafb` passed 13 seeded and 9 activated cases. The source template was unchanged and both run clones were removed. The seven files are unchanged from that tested tree. The original drafts were preserved privately, and unrelated drafts were left in place. These checks used synthetic data only.
