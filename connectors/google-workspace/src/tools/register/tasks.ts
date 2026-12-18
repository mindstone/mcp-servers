import { z } from 'zod';
import {
  handleListTaskLists,
  handleListTasks,
  handleCreateTask,
  handleUpdateTask,
  handleCompleteTask,
  handleDeleteTask
} from '../tasks-handlers.js';
import { aliased, emailShape, string, number, boolean, baseSchema } from '../input-schemas.js';
import type { RegisterTool } from './registration.js';

const listTasksSchema = aliased(z.object({
  ...emailShape,
  task_list_id: string.optional(),
  max_results: number.optional(),
  page_token: string.optional(),
  show_completed: boolean.optional(),
  show_hidden: boolean.optional(),
  due_min: string.optional(),
  due_max: string.optional(),
}), {
  task_list_id: 'taskListId',
  max_results: 'maxResults',
  page_token: 'pageToken',
  show_completed: 'showCompleted',
  show_hidden: 'showHidden',
  due_min: 'dueMin',
  due_max: 'dueMax',
});

const createTaskSchema = aliased(z.object({
  ...emailShape,
  task_list_id: string.optional(),
  title: string,
  notes: string.optional(),
  due: string.optional(),
}), { task_list_id: 'taskListId' });

const updateTaskSchema = aliased(z.object({
  ...emailShape,
  task_list_id: string.optional(),
  task_id: string,
  title: string.optional(),
  notes: string.optional(),
  due: string.optional(),
  status: z.enum(['needsAction', 'completed']).optional(),
}), { task_list_id: 'taskListId', task_id: 'taskId' });

const taskIdSchema = aliased(z.object({
  ...emailShape,
  task_list_id: string.optional(),
  task_id: string,
}), { task_list_id: 'taskListId', task_id: 'taskId' });

export function registerTasks(register: RegisterTool): void {
  register('list_task_lists', baseSchema,
    'Invalid list task lists parameters. email must be a string or undefined.',
    handleListTaskLists);
  register('list_tasks', listTasksSchema,
    'Invalid list tasks parameters. Check parameter types.',
    handleListTasks);
  register('create_task', createTaskSchema,
    'Invalid create task parameters. Required: title (string).',
    handleCreateTask);
  register('update_task', updateTaskSchema,
    'Invalid update task parameters. Required: task_id (string). Optional: title, notes, due, status.',
    handleUpdateTask);
  register('complete_task', taskIdSchema,
    'Invalid complete task parameters. Required: task_id (string).',
    handleCompleteTask);
  register('delete_task', taskIdSchema,
    'Invalid delete task parameters. Required: task_id (string).',
    handleDeleteTask);
}
