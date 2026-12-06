import { createApp } from "vue";
import App from "./App.vue";
import EditorWindow from "./EditorWindow.vue";
import LoggerWindow from "./LoggerWindow.vue";
import HistoryWindow from "./HistoryWindow.vue";

const params = new URLSearchParams(location.search);
const editor = params.get("editor");
const logger = params.get("logger");
const history = params.get("history");
const component = editor
  ? EditorWindow
  : logger
    ? LoggerWindow
    : history
      ? HistoryWindow
      : App;
createApp(component).mount("#app");
