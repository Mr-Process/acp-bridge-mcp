const fs = require('fs');

/**
 * Appends .patch or .diff to the end of a Git URL for plaintext views.
 *
 * @param {string} url - The original Git URL (e.g., a commit or pull request URL).
 * @param {string} type - 'patch' or 'diff'
 * @returns {string} The modified URL with the requested extension.
 */
function getGitPlaintextUrl(url, type = 'patch') {
  if (type !== 'patch' && type !== 'diff') {
    throw new Error('Type must be either "patch" or "diff"');
  }

  // Remove trailing slashes
  let cleanUrl = url.replace(/\/+$/, '');

  // If it already ends with .patch or .diff, return as is
  if (cleanUrl.endsWith('.patch') || cleanUrl.endsWith('.diff')) {
    return cleanUrl;
  }

  return `${cleanUrl}.${type}`;
}

/**
 * Adds labels and a milestone to a JSON project file.
 *
 * @param {string} filePath - Path to the JSON project file.
 * @param {string[]} labels - Array of labels to add.
 * @param {string} milestone - The milestone to add.
 */
function addLabelsAndMilestoneToProjectFile(filePath, labels, milestone) {
  let projectData = {};

  if (fs.existsSync(filePath)) {
    try {
      const fileContent = fs.readFileSync(filePath, 'utf8');
      projectData = JSON.parse(fileContent);
    } catch (error) {
      console.error(`Error reading or parsing ${filePath}:`, error.message);
      return;
    }
  }

  // Ensure labels is an array in the project data
  if (!Array.isArray(projectData.labels)) {
    projectData.labels = [];
  }

  // Add new labels, avoiding duplicates
  if (Array.isArray(labels)) {
    labels.forEach(label => {
      if (!projectData.labels.includes(label)) {
        projectData.labels.push(label);
      }
    });
  }

  // Set the milestone
  if (milestone) {
    projectData.milestone = milestone;
  }

  // Save the updated project data
  try {
    fs.writeFileSync(filePath, JSON.stringify(projectData, null, 2), 'utf8');
    console.log(`Successfully updated ${filePath} with labels and milestone.`);
  } catch (error) {
    console.error(`Error writing to ${filePath}:`, error.message);
  }
}

// Simple CLI wrapper
if (require.main === module) {
  const args = process.argv.slice(2);
  const command = args[0];

  if (command === 'url') {
    const url = args[1];
    const type = args[2] || 'patch';
    if (!url) {
      console.error('Usage: node github-utils.js url <github-url> [patch|diff]');
      process.exit(1);
    }
    console.log('Plaintext URL:', getGitPlaintextUrl(url, type));
  } else if (command === 'project') {
    const filePath = args[1];
    const milestone = args[2];
    const labels = args.slice(3);

    if (!filePath || !milestone) {
      console.error('Usage: node github-utils.js project <file-path> <milestone> [label1 label2 ...]');
      process.exit(1);
    }

    addLabelsAndMilestoneToProjectFile(filePath, labels, milestone);
  } else {
    console.log('Available commands:');
    console.log('  node github-utils.js url <github-url> [patch|diff]');
    console.log('  node github-utils.js project <file-path> <milestone> [label1 label2 ...]');
  }
}

module.exports = {
  getGitPlaintextUrl,
  addLabelsAndMilestoneToProjectFile
};
