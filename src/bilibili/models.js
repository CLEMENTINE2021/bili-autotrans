/**
 * Local model catalog: groups the speech-to-text (ASR) and text-translation models, and routes
 * install / uninstall / cancel requests to the service that owns each model.
 *
 * Models are never downloaded implicitly; features that need a missing model throw
 * `ModelNotInstalledError` so the UI can point the user at the model manager.
 */

export const MODEL_CATEGORIES = ['asr', 'translate', 'ocr', 'gpu'];

export class ModelNotInstalledError extends Error {
  constructor(category, message) {
    super(message);
    this.name = 'ModelNotInstalledError';
    this.code = 'MODEL_NOT_INSTALLED';
    this.category = category;
  }
}

export function isModelNotInstalledError(err) {
  return err?.code === 'MODEL_NOT_INSTALLED';
}

/**
 * @param {{ asrService: object, translator: object, gpuComponent?: object }} services Each must expose
 *   getModelInfo(), installModel(), uninstallModel() and cancelInstall(). The GPU component is optional, and
 *   its category is left out when getModelInfo() returns null (platform without a GPU build).
 */
export function createModelManager({ asrService, translator, gpuComponent = null, ocrComponent = null }) {
  const owners = { asr: asrService, translate: translator, ocr: ocrComponent, gpu: gpuComponent };

  function ownerFor(modelId) {
    for (const category of MODEL_CATEGORIES) {
      const owner = owners[category];
      if (owner?.getModelInfo?.()?.id === modelId) return owner;
    }
    const err = new Error('未知的模型');
    err.statusCode = 404;
    throw err;
  }

  function listCategories() {
    const result = [];
    for (const category of MODEL_CATEGORIES) {
      const info = owners[category]?.getModelInfo?.();
      if (info) result.push({ id: category, models: [info] });
      else if (category !== 'gpu' && category !== 'ocr') result.push({ id: category, models: [] });
    }
    return result;
  }

  /** Starts a download in the background; progress is read back through listCategories(). */
  function install(modelId) {
    const owner = ownerFor(modelId);
    owner.installModel().catch(() => {
      // the error is recorded on the model info; nothing else to do here
    });
  }

  async function uninstall(modelId) {
    await ownerFor(modelId).uninstallModel();
  }

  function cancel(modelId) {
    ownerFor(modelId).cancelInstall();
  }

  return { listCategories, install, uninstall, cancel };
}
