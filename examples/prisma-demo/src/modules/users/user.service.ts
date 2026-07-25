import { UserRepo } from './user.repo';
import { CreateUserInput } from './user.validator';

export const UserService = {
  list() {
    return UserRepo.findAll();
  },

  getById(id: number) {
    return UserRepo.findById(id);
  },

  create(input: CreateUserInput) {
    return UserRepo.create(input);
  },

  update(id: number, data: Record<string, unknown>) {
    return UserRepo.update(id, data);
  },

  delete(id: number) {
    return UserRepo.delete(id);
  },
};
