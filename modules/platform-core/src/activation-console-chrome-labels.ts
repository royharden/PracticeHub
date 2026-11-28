/**
 * Fixed chrome labels for the activation console.
 * This is not a renderer and it does not decide whether a control is enabled.
 * A request label is not an acceptance statement.
 */

export interface ActivationConsoleChromeLabels {
  status: 'labels';
  title: string;
  intro: string;
  refresh: string;
  emptyTarget: string;
  submit: string;
  caption: string;
  columns: string[];
}

export function activationConsoleChromeLabels(): ActivationConsoleChromeLabels {
  return {
    status: 'labels',
    title: 'Activation console',
    intro:
      'States come from the supplied snapshot. A request does not activate a module.',
    refresh: 'Refresh activation snapshot',
    emptyTarget: 'Choose a target state',
    submit: 'Request transition',
    caption: 'Module activation states and transition requirements',
    columns: ['Module', 'Current state', 'Requirements', 'Request'],
  };
}
