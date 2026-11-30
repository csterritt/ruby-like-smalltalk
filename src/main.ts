import { createApp } from "vue";
import App from "./App.vue";
import EditorWindow from "./EditorWindow.vue";
import LoggerWindow from "./LoggerWindow.vue";

const params = new URLSearchParams(location.search);
const editor = params.get("editor");
const logger = params.get("logger");
createApp(editor ? EditorWindow : logger ? LoggerWindow : App).mount("#app");
