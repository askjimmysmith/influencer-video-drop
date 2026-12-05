// Every spot on Amazon's "Create post" page that the uploader touches lives here.
// If Amazon changes their page and a step starts failing, this is the only file to update.
// Page: https://www.amazon.com/create/post
window.LIU_SELECTORS = {
  videoFileInput: 'input[type="file"]',

  // Pop-ups Amazon sometimes shows that we close automatically.
  dismissOnSight: [
    '[data-testid="video-apt-opt-out-button"]',
    '[data-testid="video-apt-opt-out-wrapper"]'
  ],

  // Product tagging panel
  addProductButton: '[data-testid="addButton"]',
  searchTab: '[data-testid="ocpBrowseHistory"]',
  productSearchInput: 'input.ocp-text-input',
  productCheckbox: '[data-testid="tagProductCheckBox"]',
  productListItem: '[data-testid="ocpProductListItem"]',
  productWrapperPrefix: '[data-testid="selectProductWrapper-',
  visualMatchesDeselect: '[data-testid="ocp-visual-matches-deselect-all"]',
  visualMatchesText: '[data-testid="text-ocpVisualMatchesDescription"]',
  backButton: '[data-testid="goBackButton"]',
  doneButton: '[data-testid="text-ocpDone"]',

  // Details
  removeAutoCaption: '[data-testid="removeGeneratedCaption"]',
  titleInput: '[data-testid="ocpTitleTextArea"]',
  thumbFileInput: 'input[type="file"][aria-label="Change video thumbnail"]',

  // Finish
  saveButton: '[data-testid="ocpSubmit"]',
  confirmDraft: '[data-testid="text-ocpSaveDraft"]',
  confirmSubmit: '[data-testid="text-ocpSubmit"]'
};
